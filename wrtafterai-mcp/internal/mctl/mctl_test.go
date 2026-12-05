package mctl

import (
	"strings"
	"testing"
)

func TestValidName(t *testing.T) {
	cases := map[string]bool{
		"office_agent": true,
		"a_1":          true,
		"office-agent": false,
		"server":       false,
		"bad name":     false,
		"":             false,
		"too-long-name-123456789012345678901234567890": false,
	}
	for name, want := range cases {
		if got := validName(name); got != want {
			t.Errorf("validName(%q) = %v, want %v", name, got, want)
		}
	}
}

func TestAutoNameFormat(t *testing.T) {
	name := autoName()
	if !strings.HasPrefix(name, "agent_") || len(name) != 14 {
		t.Fatalf("autoName = %q, want agent_ + 8 hex chars", name)
	}
	if !validName(name) {
		t.Fatalf("autoName produced invalid name: %q", name)
	}
}

func TestDaemonPidsExcludesSelf(t *testing.T) {
	// pidof 会按进程名匹配，CLI 自身也叫 wrtafterai-mcp，必须排除自己
	got := daemonPids("1234 5678 9999", 5678)
	if len(got) != 2 || got[0] != 1234 || got[1] != 9999 {
		t.Fatalf("daemonPids = %v, want [1234 9999] (self excluded)", got)
	}
}

func TestDaemonPidsSkipsInvalidAndInit(t *testing.T) {
	got := daemonPids("1 abc 42 -5 777", 999)
	if len(got) != 2 || got[0] != 42 || got[1] != 777 {
		t.Fatalf("daemonPids = %v, want [42 777]", got)
	}
	if got := daemonPids("", 999); len(got) != 0 {
		t.Fatalf("daemonPids(empty) = %v, want []", got)
	}
}

func TestMaskKey(t *testing.T) {
	if got := maskKey(""); got != "••••••" {
		t.Errorf("empty key mask = %q", got)
	}
	if got := maskKey("short"); got != "••••••" {
		t.Errorf("short key mask = %q", got)
	}
	key := "0123456789abcdef"
	got := maskKey(key)
	if !strings.HasPrefix(got, "012345") || !strings.HasSuffix(got, "abcdef") {
		t.Errorf("mask = %q, want first/last 6 visible", got)
	}
	if strings.Contains(got, "789a") {
		t.Errorf("mask leaks middle of key: %q", got)
	}
}
