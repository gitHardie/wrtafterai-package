package netsched

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
)

func qosTestEnv(t *testing.T) func() {
	t.Helper()
	dir := t.TempDir()
	oldCfg, oldBak, oldInit := qosConfigPath, qosBackupRoot, qosInitScript
	qosConfigPath = filepath.Join(dir, "sqm")
	qosBackupRoot = filepath.Join(dir, "backup")
	qosInitScript = filepath.Join(dir, "sqm-init")
	// 写一个可执行的假 init 脚本（测试用命令执行器 mock，不必真执行）。
	_ = os.WriteFile(qosInitScript, []byte("#!/bin/sh\n"), 0o755)

	dump := map[string]any{"interface": []map[string]any{
		{"interface": "wan", "up": true, "proto": "dhcp", "device": "eth1", "l3_device": "eth1",
			"route": []map[string]any{{"target": "0.0.0.0", "mask": 0}}},
		{"interface": "br-lan", "up": true, "proto": "static", "device": "br-lan", "route": []map[string]any{}},
	}}
	dumpJSON, _ := json.Marshal(dump)
	uciState := map[string]string{}
	restore := backend.SetExecRunner(func(ctx context.Context, name string, args []string) ([]byte, error) {
		switch name {
		case "ubus":
			return dumpJSON, nil
		case "which":
			return []byte("/usr/sbin/tc\n"), nil
		case "sh":
			return []byte(""), nil // cake 模块软检查
		case "uci":
			if len(args) == 0 {
				return []byte(""), nil
			}
			switch args[0] {
			case "-q":
				if len(args) >= 3 && args[1] == "get" {
					v := uciState[args[2]]
					return []byte(v), nil
				}
				if len(args) >= 3 && args[1] == "show" {
					return []byte(""), nil
				}
				if len(args) >= 3 && args[1] == "delete" {
					prefix := args[2] + "."
					for k := range uciState {
						if strings.HasPrefix(k, prefix) {
							delete(uciState, k)
						}
					}
				}
			case "get":
				if len(args) >= 2 {
					return []byte(uciState[args[1]]), nil
				}
			case "add":
				return []byte("cfg000001"), nil
			case "set":
				if len(args) >= 2 {
					kv := strings.SplitN(args[1], "=", 2)
					if len(kv) == 2 {
						uciState[kv[0]] = kv[1]
					}
				}
			case "rename":
				if len(args) >= 2 {
					// sqm.cfg000001=wrtafterai_qos → 改写内部 key 前缀
					parts := strings.SplitN(args[1], "=", 2)
					if len(parts) == 2 {
						for k, v := range uciState {
							if strings.HasPrefix(k, "sqm.cfg000001.") {
								uciState["sqm."+parts[1]+"."+strings.TrimPrefix(k, "sqm.cfg000001.")] = v
								delete(uciState, k)
							}
						}
					}
				}
			case "delete":
				if len(args) >= 3 {
					prefix := args[2] + "."
					for k := range uciState {
						if strings.HasPrefix(k, prefix) {
							delete(uciState, k)
						}
					}
				}
			case "commit":
				// no-op
			}
			return []byte(""), nil
		}
		return []byte(""), nil
	})
	return func() {
		restore()
		qosConfigPath, qosBackupRoot, qosInitScript = oldCfg, oldBak, oldInit
	}
}

func TestQoSValidate(t *testing.T) {
	cases := []struct {
		in   qosInput
		want bool
	}{
		{qosInput{Interface: "wan", UpMbps: 100, DownMbps: 500}, true},
		{qosInput{Interface: "br-lan", UpMbps: 100, DownMbps: 500}, true}, // 语法合法，WAN 校验另做
		{qosInput{Interface: "wan!", UpMbps: 100, DownMbps: 500}, false},
		{qosInput{Interface: "wan", UpMbps: 0, DownMbps: 500}, false},
		{qosInput{Interface: "wan", UpMbps: 100, DownMbps: 1001}, false},
	}
	for _, c := range cases {
		err := qosValidate(c.in)
		if (err == nil) != c.want {
			t.Errorf("validate %+v: got err=%v wantOK=%v", c.in, err, c.want)
		}
	}
}

func TestQoSPreviewAndWANGuard(t *testing.T) {
	defer qosTestEnv(t)()
	ctx := context.Background()
	// 合法 WAN 名与设备名都应通过。
	for _, name := range []string{"wan", "eth1"} {
		p := qosPreview(ctx, qosInput{Interface: name, UpMbps: 100, DownMbps: 500})
		if p["success"] != true {
			t.Fatalf("preview %s failed: %+v", name, p)
		}
		plan, _ := p["plan"].(map[string]any)
		if plan == nil || plan["supported"] != true {
			t.Fatalf("preview %s plan unsupported: %+v", name, plan)
		}
	}
	// LAN 必须拒绝。
	p := qosPreview(ctx, qosInput{Interface: "br-lan", UpMbps: 100, DownMbps: 500})
	if p["success"] == true {
		t.Fatal("LAN interface must be rejected")
	}
}

func TestQoSApplyTwoPhase(t *testing.T) {
	defer qosTestEnv(t)()
	ctx := context.Background()
	// 一个初始 sqm 配置，验证备份确实产生。
	_ = os.WriteFile(qosConfigPath, []byte("config queue 'old'\n\toption enabled '0'\n"), 0o644)

	prev := qosApply(ctx, qosInput{Interface: "wan", UpMbps: 100, DownMbps: 500})
	if prev["success"] != true || prev["need_confirm"] != true {
		t.Fatalf("apply preview failed: %+v", prev)
	}
	tok, _ := prev["confirm_token"].(string)
	if len(tok) != 24 {
		t.Fatalf("bad token: %q", tok)
	}
	// 令牌未确认前不应写配置。
	if _, err := os.Stat(qosConfigPath); err != nil {
		t.Fatalf("config should still exist before confirm: %v", err)
	}

	applied := qosApply(ctx, qosInput{Interface: "wan", UpMbps: 100, DownMbps: 500, Token: tok})
	if applied["success"] != true || applied["applied"] != true {
		t.Fatalf("apply failed: %+v", applied)
	}
	backup, _ := applied["backup"].(string)
	if backup == "" {
		t.Fatal("backup missing after apply")
	}
	if _, err := os.Stat(filepath.Join(qosBackupRoot, backup, "sqm")); err != nil {
		t.Fatalf("backup file missing: %v", err)
	}
	changes, _ := applied["changes"].([]string)
	joined := strings.Join(changes, "|")
	for _, want := range []string{"upload=100000", "download=500000", "interface=wan", "qdisc=cake", "script=piece_of_cake.qos"} {
		if !strings.Contains(joined, want) {
			t.Errorf("changes missing %q: %s", want, joined)
		}
	}
	status := applied["status"].(map[string]any)
	if status["on"] != true || status["up_mbps"] != 100 || status["down_mbps"] != 500 {
		t.Fatalf("status after apply mismatch: %+v", status)
	}
}

func TestQoSRejectsStaleToken(t *testing.T) {
	defer qosTestEnv(t)()
	ctx := context.Background()
	prev := qosApply(ctx, qosInput{Interface: "wan", UpMbps: 50, DownMbps: 100})
	tok, _ := prev["confirm_token"].(string)
	// 改参数再带旧 token，签名不一致必须拒绝。
	bad := qosApply(ctx, qosInput{Interface: "wan", UpMbps: 60, DownMbps: 100, Token: tok})
	if bad["success"] == true {
		t.Fatal("stale token with changed payload must be rejected")
	}
}

func TestQoSStatusAndRollback(t *testing.T) {
	defer qosTestEnv(t)()
	ctx := context.Background()
	// 确认一次 apply 建立可回滚状态。
	prev := qosApply(ctx, qosInput{Interface: "wan", UpMbps: 80, DownMbps: 160})
	tok, _ := prev["confirm_token"].(string)
	if _, err := os.Stat(qosConfigPath); os.IsNotExist(err) {
		_ = os.WriteFile(qosConfigPath, []byte("config queue 'old'\n"), 0o644)
	}
	applied := qosApply(ctx, qosInput{Interface: "wan", UpMbps: 80, DownMbps: 160, Token: tok})
	backup, _ := applied["backup"].(string)
	if backup == "" {
		// 无初始配置时备份名为空，回滚仍应可用（恢复为「无配置」）。
		t.Log("no initial config; rollback should still work via latest backup logic")
	}

	// status 只读，应反映已应用。
	st := qosStatus(ctx)
	if st["success"] != true {
		t.Fatalf("status failed: %+v", st)
	}

	// 回滚两阶段：删除本插件 section，不依赖备份是否存在。
	rb1 := qosRollback(ctx, qosRollbackInput{})
	if rb1["success"] != true || rb1["need_confirm"] != true {
		t.Fatalf("rollback preview failed: %+v", rb1)
	}
	rbtok, _ := rb1["confirm_token"].(string)
	rb2 := qosRollback(ctx, qosRollbackInput{Token: rbtok})
	if rb2["success"] != true || rb2["rolled_back"] != true {
		t.Fatalf("rollback failed: %+v", rb2)
	}
	// 回滚后状态应变为未应用。
	if st := qosStatus(ctx); st["on"] != false {
		t.Fatalf("status after rollback should be off: %+v", st)
	}
}

// TestQoSRollbackWithoutBackup 验证首次配置前无备份仍可幂等回滚。
func TestQoSRollbackWithoutBackup(t *testing.T) {
	defer qosTestEnv(t)()
	ctx := context.Background()
	rb1 := qosRollback(ctx, qosRollbackInput{})
	tok, _ := rb1["confirm_token"].(string)
	rb2 := qosRollback(ctx, qosRollbackInput{Token: tok})
	if rb2["success"] != true || rb2["rolled_back"] != true {
		t.Fatalf("rollback without backup should succeed: %+v", rb2)
	}
}
