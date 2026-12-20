package netsched

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
)

// TestIPLimitEndToEnd 用 mock 命令执行器验证两阶段预览→确认→持久化→二次撤销全链路。
func TestIPLimitEndToEnd(t *testing.T) {
	oldFile := IPLimitFile
	IPLimitFile = t.TempDir() + "/iplimit.json"
	defer func() { IPLimitFile = oldFile }()

	dump := map[string]any{"interface": []map[string]any{
		{"interface": "wan", "up": true, "proto": "dhcp", "device": "eth1", "l3_device": "eth1",
			"route": []map[string]any{{"target": "0.0.0.0", "mask": 0}}},
		{"interface": "br-lan", "up": true, "proto": "static", "device": "br-lan",
			"route": []map[string]any{}},
	}}
	dumpJSON, _ := json.Marshal(dump)

	restore := backend.SetExecRunner(func(ctx context.Context, name string, args []string) ([]byte, error) {
		switch name {
		case "ubus":
			return dumpJSON, nil
		case "which":
			return []byte("/usr/sbin/tc\n"), nil
		case "tc":
			return []byte(""), nil
		}
		return []byte(""), nil
	})
	defer restore()

	ctx := context.Background()

	// 1) 预览：不写盘、返回确认令牌。
	prev := ipLimitApply(ctx, ipLimitInput{IP: "192.168.1.23", UpMbps: 20, DownMbps: 50, Mode: "temp", TTL: 1800})
	if prev["success"] != true || prev["need_confirm"] != true {
		t.Fatalf("preview failed: %+v", prev)
	}
	tok, _ := prev["confirm_token"].(string)
	if len(tok) != 24 {
		t.Fatalf("bad token: %q", tok)
	}

	// 2) 确认：带 token 写入，策略应持久化。
	applied := ipLimitApply(ctx, ipLimitInput{IP: "192.168.1.23", UpMbps: 20, DownMbps: 50, Mode: "temp", TTL: 1800, Token: tok})
	if applied["success"] != true || applied["applied"] != true {
		t.Fatalf("apply failed: %+v", applied)
	}
	changes, _ := applied["changes"].([]string)
	if len(changes) != 2 || !strings.Contains(changes[0], "flower") {
		t.Fatalf("unexpected tc changes: %+v", changes)
	}
	st := readIPLimitState()
	if len(st.Rules) != 1 || st.Rules[0].Iface != "eth1" || st.Rules[0].Mode != "temp" {
		t.Fatalf("persist mismatch: %+v", st)
	}

	// 3) 同 IP 重复设置应被拒绝。
	dup := ipLimitPreview(ctx, ipLimitInput{IP: "192.168.1.23", UpMbps: 10, DownMbps: 10, Mode: "long"})
	if dup["success"] == true {
		t.Error("duplicate IP should be rejected")
	}

	// 4) status 应列出该策略。
	status := ipLimitStatus(ctx)
	if status["count"] != float64(1) && status["count"] != 1 {
		t.Fatalf("status count: %+v", status["count"])
	}

	// 5) 撤销两阶段。
	rv1 := ipLimitRevoke(ctx, "192.168.1.23", "")
	if rv1["success"] != true || rv1["need_confirm"] != true {
		t.Fatalf("revoke preview failed: %+v", rv1)
	}
	rvtok, _ := rv1["confirm_token"].(string)
	rv2 := ipLimitRevoke(ctx, "192.168.1.23", rvtok)
	if rv2["success"] != true || rv2["revoked"] != true {
		t.Fatalf("revoke failed: %+v", rv2)
	}
	if len(readIPLimitState().Rules) != 0 {
		t.Error("rules not empty after revoke")
	}
}

// TestIPLimitLongLivedHasNoExpiry 验证长期策略 expire_at=0。
func TestIPLimitLongLivedHasNoExpiry(t *testing.T) {
	oldFile := IPLimitFile
	IPLimitFile = t.TempDir() + "/iplimit.json"
	defer func() { IPLimitFile = oldFile }()

	dump := map[string]any{"interface": []map[string]any{
		{"interface": "wan", "up": true, "proto": "dhcp", "device": "eth1", "l3_device": "eth1",
			"route": []map[string]any{{"target": "0.0.0.0", "mask": 0}}},
	}}
	dumpJSON, _ := json.Marshal(dump)
	restore := backend.SetExecRunner(func(ctx context.Context, name string, args []string) ([]byte, error) {
		if name == "ubus" {
			return dumpJSON, nil
		}
		return []byte(""), nil
	})
	defer restore()

	ctx := context.Background()
	prev := ipLimitApply(ctx, ipLimitInput{IP: "10.0.0.5", UpMbps: 5, DownMbps: 8, Mode: "long"})
	tok, _ := prev["confirm_token"].(string)
	ipLimitApply(ctx, ipLimitInput{IP: "10.0.0.5", UpMbps: 5, DownMbps: 8, Mode: "long", Token: tok})
	r := readIPLimitState().Rules[0]
	if r.Mode != "long" || r.ExpireAt != 0 {
		t.Fatalf("long rule must have expire_at=0: %+v", r)
	}
}
