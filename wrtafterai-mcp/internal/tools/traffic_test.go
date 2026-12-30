package tools

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
)

func TestParseNlbwJSON(t *testing.T) {
	// LuCI 的 nlbwmon-action 与 /usr/sbin/nlbw -c json -g mac 的真实列顺序
	raw := `{"columns":["mac","conns","rx_bytes","rx_pkts","tx_bytes","tx_pkts"],"data":[
		["aa:bb:cc:dd:ee:01",12,1048576,800,2097152,900],
		["AA:BB:CC:DD:EE:02",3,524288,100,0,0]
	]}`
	rows, err := parseNlbwJSON(raw)
	if err != nil {
		t.Fatalf("parseNlbwJSON error: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("got %d rows, want 2", len(rows))
	}
	if rows[0].Mac != "aa:bb:cc:dd:ee:01" || rows[0].Conns != 12 || rows[0].Rx != 1048576 || rows[0].Tx != 2097152 {
		t.Fatalf("row0 mismatch: %+v", rows[0])
	}
	if rows[1].Rx != 524288 || rows[1].Tx != 0 {
		t.Fatalf("row1 mismatch: %+v", rows[1])
	}
}

func TestParseNlbwJSONColumnOrder(t *testing.T) {
	// 列顺序不同（如 -g family,mac,...）时仍按列名取值
	raw := `{"columns":["family","mac","conns","rx_bytes","rx_pkts","tx_bytes","tx_pkts"],"data":[
		[4,"11:22:33:44:55:66",5,4096,20,8192,40]
	]}`
	rows, err := parseNlbwJSON(raw)
	if err != nil {
		t.Fatalf("parseNlbwJSON error: %v", err)
	}
	if len(rows) != 1 || rows[0].Mac != "11:22:33:44:55:66" || rows[0].Rx != 4096 || rows[0].Tx != 8192 {
		t.Fatalf("row mismatch: %+v", rows)
	}
}

func TestParseNlbwJSONEmptyAndErrors(t *testing.T) {
	rows, err := parseNlbwJSON(`{"columns":["mac","conns","rx_bytes","tx_bytes"],"data":[]}`)
	if err != nil || len(rows) != 0 {
		t.Fatalf("empty data: rows=%v err=%v", rows, err)
	}
	if _, err := parseNlbwJSON(`not json`); err == nil {
		t.Fatal("invalid json should fail")
	}
	if _, err := parseNlbwJSON(`{"columns":["mac"],"data":[]}`); err == nil {
		t.Fatal("missing rx_bytes/tx_bytes columns should fail")
	}
}

func TestTrafficByDeviceHandlerCLI(t *testing.T) {
	var called string
	restore := backend.SetExecRunner(func(ctx context.Context, name string, args []string) ([]byte, error) {
		if name == "/usr/sbin/nlbw" {
			called = name + " " + strings.Join(args, " ")
			return []byte(`{"columns":["mac","conns","rx_bytes","tx_bytes"],"data":[
				["aa:bb:cc:dd:ee:01",3,1048576,10485760],
				["aa:bb:cc:dd:ee:02",1,2097152,0]
			]}`), nil
		}
		return nil, errors.New("not found")
	})
	defer restore()

	_, out, err := trafficByDeviceHandler(context.Background(), nil, trafficByDeviceInput{})
	if err != nil {
		t.Fatalf("handler error: %v", err)
	}
	if called != "/usr/sbin/nlbw -c json -g mac" {
		t.Fatalf("unexpected command: %q", called)
	}
	if out.Count != 2 || len(out.Devices) != 2 {
		t.Fatalf("unexpected count: %+v", out)
	}
	// 按 total_mb 降序：设备 01 为 11MB，设备 02 为 2MB
	if out.Devices[0].MAC != "aa:bb:cc:dd:ee:01" || out.Devices[0].TotalMB != 11 {
		t.Fatalf("order/total mismatch: %+v", out.Devices[0])
	}
	if out.Devices[1].TotalMB != 2 {
		t.Fatalf("row1 total mismatch: %+v", out.Devices[1])
	}
}

func TestTrafficByDeviceHandlerErrorHint(t *testing.T) {
	restore := backend.SetExecRunner(func(ctx context.Context, name string, args []string) ([]byte, error) {
		return nil, errors.New("Not found")
	})
	defer restore()

	_, _, err := trafficByDeviceHandler(context.Background(), nil, trafficByDeviceInput{})
	if err == nil {
		t.Fatal("expected error when both CLI and ubus fail")
	}
	if !strings.Contains(err.Error(), "nlbwmon 统计不可用") || !strings.Contains(err.Error(), "/usr/sbin/nlbw") {
		t.Fatalf("unexpected error message: %v", err)
	}
	if strings.Contains(err.Error(), "未安装 nlbwmon，可在固件中启用") {
		t.Fatalf("misleading install-only message: %v", err)
	}
}
