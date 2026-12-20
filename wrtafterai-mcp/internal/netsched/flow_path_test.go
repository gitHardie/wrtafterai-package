package netsched

import (
	"testing"
	"time"
)

// 以下 chains 取自真机 /connections 实测（2026-12-19），不是构造出来的理想数据。
var realDirectChains = []string{"DIRECT", "🎯 绕过代理", "🍎 苹果服务"}
var realProxyChains = []string{"[Hy2]H.TW.HiNet:直連HY2.41115", "🦊 ChinaG", "Ⓜ️ 微软服务"}

func testDetect(mode string) DetectResult {
	return DetectResult{Mode: mode, Wans: []Wan{{Name: "wan", Device: "eth1", Proto: "dhcp"}}, WanCount: 1}
}

func TestApplyChainPath(t *testing.T) {
	d := testDetect("full")
	cases := []struct {
		name   string
		chains []string
		path   string
		egress string
		unk    bool
	}{
		{"绕过代理的直连", realDirectChains, "direct", "DIRECT", false},
		{"代理链末跳", realProxyChains, "openclash", realProxyChains[0], false},
		{"仅 DIRECT", []string{"DIRECT"}, "direct", "DIRECT", false},
		{"首轮空链", nil, "unknown", "", true},
	}
	for _, tc := range cases {
		e := ConnEvent{Path: "unknown", Src: "clash"}
		applyChainPath(&e, d, Connection{Chains: tc.chains})
		if e.Path != tc.path || e.Egress != tc.egress {
			t.Errorf("%s: 得到 path=%q egress=%q，期望 %q/%q", tc.name, e.Path, e.Egress, tc.path, tc.egress)
		}
		gotUnk := false
		for _, u := range e.Unknowns {
			if u == "chains" {
				gotUnk = true
			}
		}
		if gotUnk != tc.unk {
			t.Errorf("%s: chains 未知标记 = %v，期望 %v", tc.name, gotUnk, tc.unk)
		}
	}
}

func TestApplyChainPathLaterObservation(t *testing.T) {
	e := ConnEvent{Path: "unknown", Src: "clash", Unknowns: []string{"chains"}}
	d := testDetect("full")
	if sameStrings(nil, []string{"DIRECT"}) {
		t.Fatal("空链与后到的规则链不得判为相同")
	}
	e.Chains = append([]string(nil), realDirectChains...)
	e.Unknowns = dropUnknown(e.Unknowns, "chains")
	applyChainPath(&e, d, Connection{Chains: realDirectChains})
	if e.Path != "direct" || e.Egress != "DIRECT" || len(e.Unknowns) != 0 {
		t.Fatalf("后到规则链未重算：%#v", e)
	}
}

func TestEgressNodeIDNoGuess(t *testing.T) {
	d := testDetect("full")
	cases := []struct {
		name string
		e    ConnEvent
		want string
	}{
		{"直连走唯一实测 WAN", ConnEvent{Path: "direct", Egress: "DIRECT"}, "egress:eth1"},
		{"代理链末跳", ConnEvent{Path: "openclash", Egress: realProxyChains[0]}, "chain:" + realProxyChains[0]},
		{"路径未知不推定 eth1", ConnEvent{Path: "unknown"}, unknownEgressID},
		{"openclash 但无末跳", ConnEvent{Path: "openclash"}, unknownEgressID},
	}
	for _, tc := range cases {
		if got := egressNodeID(tc.e, d); got != tc.want {
			t.Errorf("%s: 得到 %q，期望 %q", tc.name, got, tc.want)
		}
	}
	md := testDetect("multiwan")
	if got := egressNodeID(ConnEvent{Path: "wan", Egress: "wan"}, md); got != "egress:eth1" {
		t.Errorf("multiwan 实测出口应落 eth1，得到 %q", got)
	}
	if got := egressNodeID(ConnEvent{Path: "unknown", Egress: "wan"}, md); got != unknownEgressID {
		t.Errorf("multiwan 未知路径不得套用 wan 出口，得到 %q", got)
	}
}

func TestFlowFocusKeepsLowByteDirectDestination(t *testing.T) {
	d := testDetect("full")
	known := map[string]string{"egress:eth1": "eth1", "chain:节点A": "节点A", unknownEgressID: "出口未知"}
	now := time.Now().Unix()
	rows := []ConnEvent{}
	for i := 0; i < 10; i++ {
		rows = append(rows, ConnEvent{Ts: now - int64(i), Dev: "PC",
			Host: "proxy" + string(rune('a'+i)) + ".example.com",
			Path: "openclash", Egress: "节点A", Down: int64(100-i) * 1048576})
	}
	// 真机形态：直连 1259 条连接仅 0.73 MB，按吞吐排序必被挤出 Top N。
	rows = append(rows, ConnEvent{Ts: now - 1, Dev: "PC", Host: "mtalk.google.com",
		Path: "direct", Egress: "DIRECT", Down: 1024})
	global, _ := flowFocus(rows, d, known, unknownEgressID, now-3600, now-maxFocusSeconds)
	found := false
	for _, x := range global {
		if x.Label == "mtalk.google.com" {
			found = true
			if len(x.Vias) == 0 || x.Vias[0].ID != "egress:eth1" {
				t.Errorf("直连目的应挂 eth1，得到 %+v", x.Vias)
			}
		}
	}
	if !found {
		t.Fatalf("小流量直连目的被全局吞吐 Top N 挤掉：%+v", global)
	}
	if len(global) != maxFlowDestNodes {
		t.Errorf("目的节点数应为 %d，得到 %d", maxFlowDestNodes, len(global))
	}
}

func TestFlowFocusDualWindowAndMultiVia(t *testing.T) {
	d := testDetect("full")
	known := map[string]string{"egress:eth1": "eth1", "chain:节点A": "节点A", unknownEgressID: "出口未知"}
	now := time.Now().Unix()
	rows := []ConnEvent{
		// 10 分钟前：只应出现在全局目的地（1h 窗），不应出现在 30s hover 聚焦里。
		{Ts: now - 600, Dev: "PC", Host: "old.example.com", Path: "direct", Egress: "DIRECT", Down: 5 * 1048576},
		// 刚刚：同一域名既有直连又有代理，两条 via 都要保留，吞吐大者作兼容用 Via。
		{Ts: now - 2, Dev: "PC", Host: "mix.example.com", Path: "direct", Egress: "DIRECT", Down: 1 * 1048576},
		{Ts: now - 1, Dev: "PC", Host: "mix.example.com", Path: "openclash", Egress: "节点A", Down: 9 * 1048576},
	}
	global, focus := flowFocus(rows, d, known, unknownEgressID, now-3600, now-maxFocusSeconds)
	if len(global) != 2 {
		t.Fatalf("全局目的地应用 1h 窗，得到 %d 个，期望 2", len(global))
	}
	if global[0].Label != "mix.example.com" || global[0].MB != 10 {
		t.Errorf("全局排序/累计错误：%+v", global[0])
	}
	if len(global[0].Vias) != 2 {
		t.Fatalf("同一目的应有两个实测出口，得到 %+v", global[0].Vias)
	}
	if global[0].Via != "chain:节点A" || global[0].Vias[0].ID != "chain:节点A" {
		t.Errorf("Via 应取吞吐最大的出口，得到 %+v", global[0].Vias)
	}
	f := focus["PC"]
	if len(f) != 1 || f[0].Label != "mix.example.com" {
		t.Errorf("30s hover 聚焦不应包含 10 分钟前的事件，得到 %+v", f)
	}
}
