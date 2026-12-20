package netsched

import (
	"context"
	"testing"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
)

// 真机 2026-12-19 ubus call network.interface dump 的关键片段：
// mask 是数字 0（不是字符串），wan/wan6 共用 eth1，wan6 带 :: 默认路由。
// 旧代码把 Mask 声明成 string 会让整个 dump 解析失败，WAN 检测报「未启用」并降级模式。
const realIfaceDump = `{"interface":[
 {"interface":"lan","up":true,"l3_device":"br-lan","proto":"static","device":"br-lan"},
 {"interface":"wan","up":true,"l3_device":"eth1","proto":"dhcp","device":"eth1",
  "route":[{"target":"0.0.0.0","mask":0,"nexthop":"192.168.1.1","source":"192.168.1.2/32"}]},
 {"interface":"wan6","up":true,"l3_device":"eth1","proto":"dhcpv6","device":"eth1",
  "route":[{"target":"2408:8256:3488:974::","mask":64,"nexthop":"::","metric":256},
           {"target":"::","mask":0,"nexthop":"fe80::1","metric":640}]}
]}`

// 用真机 dump 验证 WAN 枚举与模式判定，防止类型/双栈去重回归。
func TestFixRealIfaceDump(t *testing.T) {
	payload := realIfaceDump
	restore := backend.SetExecRunner(func(ctx context.Context, name string, args []string) ([]byte, error) {
		if name == "ubus" && len(args) >= 3 && args[1] == "network.interface" && args[2] == "dump" {
			return []byte(payload), nil
		}
		return []byte(""), nil
	})
	defer restore()

	wans, err := Wans(context.Background())
	if err != nil {
		t.Fatalf("Wans 解析失败: %v", err)
	}
	if len(wans) != 1 {
		t.Fatalf("期望 1 个 WAN 出口（wan/wan6 共 eth1 合并），实得 %d: %+v", len(wans), wans)
	}
	if wans[0].Name != "wan" || wans[0].Device != "eth1" || !wans[0].Up {
		t.Fatalf("WAN 详情不符: %+v", wans[0])
	}
	on := map[string]bool{
		"oc": true, "api": true, "wan": true, "ct": true,
		"wifi": false, "nlbw": false, "part": true, "dns": false, "sniff": false,
	}
	c := Config{Mode: "auto"}
	if got := decide(c, on, len(wans)); got != "full" {
		t.Fatalf("真机应判 full，实得 %s", got)
	}
	rs := reasons(c, on, len(wans), true, "")
	if rs[0] == "" || len(rs) < 2 {
		t.Fatal("reasons 应首行给出判定并列出降级项")
	}
	t.Logf("wans=%+v mode=full reasons=%v", wans, rs)
}

// nlbwmon / wifi 缺失不得再把 full 打成 minimal。
func TestFixNoWifiNoNlbwStillFull(t *testing.T) {
	on := map[string]bool{"oc": true, "api": true, "wan": true, "ct": true}
	if got := decide(Config{Mode: "auto"}, on, 1); got != "full" {
		t.Fatalf("无 wifi/nlbw 仍应 full，实得 %s", got)
	}
	if got := decide(Config{Mode: "auto"}, on, 3); got != "multiwan" {
		t.Fatalf("3 个出口应 multiwan，实得 %s", got)
	}
	if got := decide(Config{Mode: "auto"}, map[string]bool{}, 0); got != "minimal" {
		t.Fatalf("无连接级数据应 minimal，实得 %s", got)
	}
}
