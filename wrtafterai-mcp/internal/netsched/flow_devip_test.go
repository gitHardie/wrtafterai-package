package netsched

import (
	"encoding/json"
	"strings"
	"testing"
)

// TestDevIPIndexHostnameToIP：主机名必须与真实 IPv4 分离，限流面板只能拿到后者。
func TestDevIPIndexHostnameToIP(t *testing.T) {
	rows := []ConnEvent{
		{Dev: "DESKTOP-ABC", DevIP: "192.168.1.23", Down: 3 * 1048576},
		{Dev: "iPhone", DevIP: "192.168.1.41", Down: 1 * 1048576},
		// 同一设备重复事件不得覆盖已有映射。
		{Dev: "DESKTOP-ABC", DevIP: "192.168.1.23", Down: 2 * 1048576},
		// 没有主机名时，用 DevIP 自身作为设备名（与 FlowView 的回落一致）。
		{Dev: "", DevIP: "192.168.1.77", Down: 1048576},
	}
	got := devIPIndex(rows)
	want := map[string]string{
		"DESKTOP-ABC":  "192.168.1.23",
		"iPhone":       "192.168.1.41",
		"192.168.1.77": "192.168.1.77",
	}
	if len(got) != len(want) {
		t.Fatalf("映射条目数 = %d，期望 %d：%+v", len(got), len(want), got)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("设备 %q 的 IP = %q，期望 %q", k, got[k], v)
		}
	}
}

// TestDevIPIndexRejectsNonIPv4：非法/保留/IPv6 地址不得进入映射，
// 否则前端会把主机名或不可用地址写进按 IP 限流策略。
func TestDevIPIndexRejectsNonIPv4(t *testing.T) {
	rows := []ConnEvent{
		{Dev: "hostA", DevIP: "not-an-ip"},
		{Dev: "hostB", DevIP: "127.0.0.1"},
		{Dev: "hostC", DevIP: "224.0.0.1"},
		{Dev: "hostD", DevIP: "0.0.0.0"},
		{Dev: "hostE", DevIP: "fe80::1"},
		{Dev: "hostF", DevIP: ""},
		{Dev: "hostG", DevIP: "10.0.0.9"}, // 唯一合法项
	}
	got := devIPIndex(rows)
	if len(got) != 1 || got["hostG"] != "10.0.0.9" {
		t.Fatalf("应只保留合法单播 IPv4，得到 %+v", got)
	}
}

// TestFlowNodeDevIPJSONTag：dev_ip 必须能被 JSON 序列化出来供 LuCI 读取。
func TestFlowNodeDevIPJSONTag(t *testing.T) {
	n := FlowNode{ID: "dev:PC", Label: "PC", Kind: "device", Dev: "PC", IP: "192.168.1.23"}
	b, err := json.Marshal(n)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), `"dev_ip":"192.168.1.23"`) {
		t.Fatalf("节点 JSON 缺少 dev_ip：%s", b)
	}
	if !strings.Contains(string(b), `"label":"PC"`) {
		t.Fatalf("节点 JSON 缺少 label(主机名)：%s", b)
	}
}
