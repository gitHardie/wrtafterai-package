package netsched

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func withIPLimitFile(t *testing.T) {
	t.Helper()
	old := IPLimitFile
	dir := t.TempDir()
	IPLimitFile = filepath.Join(dir, "iplimit.json")
	t.Cleanup(func() { IPLimitFile = old })
}

func TestValidIPLimitIP(t *testing.T) {
	cases := []struct {
		ip   string
		want bool
	}{
		{"192.168.1.23", true},
		{"10.0.0.1", true},
		{"127.0.0.1", false},
		{"224.0.0.1", false},
		{"0.0.0.0", false},
		{"not-an-ip", false},
		{"192.168.1.999", false},
		{"::1", false},
	}
	for _, c := range cases {
		err := validIPLimitIP(c.ip)
		if (err == nil) != c.want {
			t.Errorf("validIPLimitIP(%q): got err=%v, want valid=%v", c.ip, err, c.want)
		}
	}
}

func TestNormalizeIPLimitMode(t *testing.T) {
	if m, err := normalizeIPLimitMode("temp"); err != nil || m != "temp" {
		t.Errorf("temp: %q %v", m, err)
	}
	if m, err := normalizeIPLimitMode("long"); err != nil || m != "long" {
		t.Errorf("long: %q %v", m, err)
	}
	if _, err := normalizeIPLimitMode("forever"); err == nil {
		t.Error("forever should be rejected")
	}
}

func TestIPLimitStateRoundTrip(t *testing.T) {
	withIPLimitFile(t)
	st := IPLimitState{
		Rules: []IPLimitRule{
			{IP: "192.168.1.23", UpMbps: 20, DownMbps: 50, Mode: "temp", ExpireAt: 1000, Iface: "eth1", Priority: 100},
		},
		NextPrio: 101,
	}
	if err := writeIPLimitState(st); err != nil {
		t.Fatalf("write: %v", err)
	}
	got := readIPLimitState()
	if len(got.Rules) != 1 || got.Rules[0].IP != "192.168.1.23" || got.NextPrio != 101 {
		t.Fatalf("round trip mismatch: %+v", got)
	}
	// 权限应为 600。
	info, err := os.Stat(IPLimitFile)
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if info.Mode().Perm() != 0600 {
		t.Errorf("perm = %v, want 600", info.Mode().Perm())
	}
}

func TestIPLimitStateCorruptFallback(t *testing.T) {
	withIPLimitFile(t)
	if err := os.MkdirAll(filepath.Dir(IPLimitFile), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(IPLimitFile, []byte("{not json"), 0600); err != nil {
		t.Fatal(err)
	}
	st := readIPLimitState()
	if len(st.Rules) != 0 || st.NextPrio != 100 {
		t.Errorf("corrupt fallback: %+v", st)
	}
}

func TestExpireRulesRemovesTempOnly(t *testing.T) {
	withIPLimitFile(t)
	now := time.Now().Unix()
	st := IPLimitState{
		Rules: []IPLimitRule{
			{IP: "192.168.1.23", Mode: "temp", ExpireAt: now - 10, Iface: "eth1", Priority: 100},
			{IP: "192.168.1.41", Mode: "long", ExpireAt: 0, Iface: "eth1", Priority: 101},
			{IP: "192.168.1.55", Mode: "temp", ExpireAt: now + 1000, Iface: "eth1", Priority: 102},
		},
		NextPrio: 103,
	}
	if err := writeIPLimitState(st); err != nil {
		t.Fatal(err)
	}
	// expireRules 会尝试 tc del（真机无 tc 时忽略错误），只验证状态清理。
	removed, err := expireRules(context.Background())
	if err != nil {
		t.Fatalf("expire: %v", err)
	}
	if len(removed) != 1 || removed[0] != "192.168.1.23" {
		t.Fatalf("removed = %v", removed)
	}
	got := readIPLimitState()
	if len(got.Rules) != 2 {
		t.Fatalf("want 2 rules left, got %d", len(got.Rules))
	}
	for _, r := range got.Rules {
		if r.IP == "192.168.1.23" {
			t.Error("expired temp rule still present")
		}
	}
}

func TestIPLimitApplySignBindsAllFields(t *testing.T) {
	a := ipLimitApplySign(ipLimitInput{IP: "192.168.1.23", UpMbps: 20, DownMbps: 50, Mode: "temp", TTL: 1800})
	b := ipLimitApplySign(ipLimitInput{IP: "192.168.1.23", UpMbps: 20, DownMbps: 50, Mode: "temp", TTL: 3600})
	if a["ttl"] == b["ttl"] {
		t.Error("TTL change must change signature")
	}
	c := ipLimitApplySign(ipLimitInput{IP: "192.168.1.24", UpMbps: 20, DownMbps: 50, Mode: "temp", TTL: 1800})
	if a["ip"] == c["ip"] {
		t.Error("IP change must change signature")
	}
}

func TestIPLimitPreviewRejectsBadInput(t *testing.T) {
	ctx := context.Background()
	if r := ipLimitPreview(ctx, ipLimitInput{IP: "127.0.0.1", UpMbps: 20, DownMbps: 50, Mode: "temp"}); r["success"] == true {
		t.Error("loopback should be rejected")
	}
	if r := ipLimitPreview(ctx, ipLimitInput{IP: "192.168.1.23", UpMbps: 0, DownMbps: 50, Mode: "temp"}); r["success"] == true {
		t.Error("zero rate should be rejected")
	}
	if r := ipLimitPreview(ctx, ipLimitInput{IP: "192.168.1.23", UpMbps: 20, DownMbps: 50, Mode: "bad"}); r["success"] == true {
		t.Error("bad mode should be rejected")
	}
}
