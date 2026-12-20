package tools

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestQoSPolicyValidate(t *testing.T) {
	cases := []struct {
		name string
		p    qosPolicy
		ok   bool
	}{
		{"valid", qosPolicy{"wan", 90000, 90000, "cake"}, true},
		{"fq_codel", qosPolicy{"wan2", 100, 1000000, "fq_codel"}, true},
		{"bad interface chars", qosPolicy{"eth 1", 1000, 1000, "cake"}, false},
		{"empty interface", qosPolicy{"", 1000, 1000, "cake"}, false},
		{"upload too low", qosPolicy{"wan", 99, 1000, "cake"}, false},
		{"download too high", qosPolicy{"wan", 1000, 1000001, "cake"}, false},
		{"bad qdisc", qosPolicy{"wan", 1000, 1000, "htb"}, false},
	}
	for _, tc := range cases {
		err := tc.p.validate()
		if tc.ok && err != nil {
			t.Errorf("%s: unexpected error %v", tc.name, err)
		}
		if !tc.ok && err == nil {
			t.Errorf("%s: expected rejection", tc.name)
		}
	}
}

func TestUCiEnabledSections(t *testing.T) {
	out := "sqm.@queue[0]=queue\n" +
		"sqm.@queue[0].enabled=1\n" +
		"sqm.@queue[0].interface=eth1\n" +
		"sqm.@queue[1]=queue\n" +
		"sqm.@queue[1].enabled='0'\n" +
		"sqm.wrtafterai_qos=queue\n" +
		"sqm.wrtafterai_qos.enabled=1\n"
	got := uciEnabledSections(out, "sqm")
	want := []string{"@queue[0]", "wrtafterai_qos"}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Errorf("got %v, want %v", got, want)
			break
		}
	}
}

func TestQoSRollbackBackupRoundTrip(t *testing.T) {
	tmp := t.TempDir()
	oldConfig, oldRoot := qosConfigPath, qosBackupRoot
	qosConfigPath = filepath.Join(tmp, "sqm")
	qosBackupRoot = filepath.Join(tmp, "backup")
	defer func() { qosConfigPath, qosBackupRoot = oldConfig, oldRoot }()

	original := "config queue 'user'\n\toption enabled '0'\n"
	if err := os.WriteFile(qosConfigPath, []byte(original), 0o644); err != nil {
		t.Fatal(err)
	}
	name, err := backupQoSConfig()
	if err != nil || name == "" {
		t.Fatalf("backup: name=%q err=%v", name, err)
	}
	if !qosBackupNameRE.MatchString(name) {
		t.Errorf("bad backup name %q", name)
	}
	if got := latestQoSBackup(); got != name {
		t.Errorf("latest = %q, want %q", got, name)
	}
	// 改写配置再恢复
	_ = os.WriteFile(qosConfigPath, []byte("config queue 'changed'\n"), 0o644)
	if err := restoreQoSBackup(name); err != nil {
		t.Fatalf("restore: %v", err)
	}
	b, _ := os.ReadFile(qosConfigPath)
	if string(b) != original {
		t.Errorf("restored content wrong: %q", string(b))
	}
}

func TestQoSRollbackRejectsBadName(t *testing.T) {
	for _, name := range []string{"../etc/passwd", "abc", "20260101-120000/../../x", ""} {
		if qosBackupNameRE.MatchString(name) {
			t.Errorf("%q should be rejected", name)
		}
	}
}

func TestQoSPreviewRejectsNonWANInterface(t *testing.T) {
	// 不注入 ubus mock：Wans 会拿到空列表，任何接口都应被拒，且 reason 列出可用出口。
	_, out, err := qosPreviewHandler(context.Background(), nil, qosPolicyInput{
		Interface: "br-lan", UploadKbps: 1000, DownloadKbps: 1000, Qdisc: "cake",
	})
	if err != nil {
		t.Fatalf("preview should not return transport error: %v", err)
	}
	if out.Supported == nil || *out.Supported {
		t.Errorf("non-WAN interface must be unsupported")
	}
	if len(out.Reasons) == 0 || !strings.Contains(out.Reasons[0], "WAN") {
		t.Errorf("expected WAN reason, got %v", out.Reasons)
	}
}

func TestQoSPolicyFromInputDefaultsQdisc(t *testing.T) {
	p := qosPolicyFromInput(qosPolicyInput{Interface: "wan", UploadKbps: 1000, DownloadKbps: 1000})
	if p.Qdisc != "cake" {
		t.Errorf("default qdisc = %q, want cake", p.Qdisc)
	}
}
