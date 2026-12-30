// traffic 域：router.realtime_traffic（/proc/net/dev 双采样）+ router.traffic_by_device（nlbwmon）。
package tools

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// ---- router.realtime_traffic ----

type trafficRow struct {
	Iface  string  `json:"iface"`
	RxKBps float64 `json:"rx_kbps"`
	TxKBps float64 `json:"tx_kbps"`
}

type realtimeTrafficOutput struct {
	IntervalSec int          `json:"interval_sec"`
	Active      []trafficRow `json:"active,omitempty"`
	TotalRxKBps float64      `json:"total_rx_kbps"`
	TotalTxKBps float64      `json:"total_tx_kbps"`
	Note        string       `json:"note,omitempty"`
}

type realtimeTrafficInput struct{}

// realtimeTrafficHandler 采样两次（间隔 1s）计算每活跃接口速率。
// 聚合法：/proc/net/dev 计数器差值，非逐设备精确计量。
func realtimeTrafficHandler(ctx context.Context, req *mcp.CallToolRequest, in realtimeTrafficInput) (*mcp.CallToolResult, realtimeTrafficOutput, error) {
	const interval = time.Second
	var out realtimeTrafficOutput

	first, err := backend.NetDev()
	if err != nil {
		return nil, out, errNetDev(err)
	}
	select {
	case <-time.After(interval):
	case <-ctx.Done():
		return nil, out, ctx.Err()
	}
	second, err := backend.NetDev()
	if err != nil {
		return nil, out, errNetDev(err)
	}

	prev := map[string]backend.IfaceCounters{}
	for _, c := range first {
		prev[c.Iface] = c
	}
	for _, c := range second {
		if c.Iface == "lo" {
			continue
		}
		p, ok := prev[c.Iface]
		if !ok {
			continue // 采样中途新出现的接口无基线
		}
		rxD := delta(c.RxBytes, p.RxBytes)
		txD := delta(c.TxBytes, p.TxBytes)
		if rxD == 0 && txD == 0 {
			continue // 非活跃接口不输出
		}
		row := trafficRow{
			Iface:  c.Iface,
			RxKBps: float64(rxD) / 1024 / interval.Seconds(),
			TxKBps: float64(txD) / 1024 / interval.Seconds(),
		}
		out.Active = append(out.Active, row)
		out.TotalRxKBps += row.RxKBps
		out.TotalTxKBps += row.TxKBps
	}
	out.IntervalSec = int(interval.Seconds())
	if len(out.Active) == 0 {
		out.Note = "no active interface traffic during sampling window"
	}
	return nil, out, nil
}

// delta 计数器差值（计数器回绕/重启时返回 0）。
func delta(cur, prev uint64) uint64 {
	if cur < prev {
		return 0
	}
	return cur - prev
}

func errNetDev(err error) error {
	return &simpleError{"读取 /proc/net/dev 失败: " + err.Error()}
}

// ---- router.traffic_by_device ----

type nlbwRow struct {
	Mac   string `json:"mac"`
	Conns uint64 `json:"conns"`
	Rx    uint64 `json:"rx"` // bytes
	Tx    uint64 `json:"tx"` // bytes
}

type devTraffic struct {
	MAC      string  `json:"mac"`
	Hostname string  `json:"hostname,omitempty"`
	Conns    uint64  `json:"conns,omitempty"`
	RxMB     float64 `json:"rx_mb"`
	TxMB     float64 `json:"tx_mb"`
	TotalMB  float64 `json:"total_mb"`
}

type trafficByDeviceOutput struct {
	Count   int          `json:"count,omitempty"`
	Period  string       `json:"period,omitempty"`
	Devices []devTraffic `json:"devices,omitempty"`
	Note    string       `json:"note,omitempty"`
}

type trafficByDeviceInput struct{}

func trafficByDeviceHandler(ctx context.Context, req *mcp.CallToolRequest, in trafficByDeviceInput) (*mcp.CallToolResult, trafficByDeviceOutput, error) {
	var out trafficByDeviceOutput

	// 标准 nlbwmon 包（含 25.12）没有注册 ubus nlbw 对象，数据由 /usr/sbin/nlbw
	// 通过 /var/run/nlbwmon.sock 直接读取统计库；先走 CLI，ubus 仅作旧版本兼容回退。
	rows, cliErr := nlbwRowsByCLI(ctx)
	if cliErr != nil {
		var nl struct {
			Devices []nlbwRow `json:"devices"`
			Rows    []nlbwRow `json:"rows"`
			Period  struct {
				Start int64 `json:"start"`
				End   int64 `json:"end"`
			} `json:"period"`
		}
		if err := backend.UbusCall(ctx, "nlbw", "get", nil, &nl); err != nil {
			return nil, out, errNlbw(fmt.Errorf("CLI: %v; ubus: %v", cliErr, err))
		}
		rows = nl.Devices
		if len(rows) == 0 {
			rows = nl.Rows
		}
		if nl.Period.Start > 0 {
			out.Period = time.Unix(nl.Period.Start, 0).UTC().Format("2006-01-02") +
				" ~ " + time.Unix(nl.Period.End, 0).UTC().Format("2006-01-02")
		}
	}
	if len(rows) == 0 {
		out.Note = "nlbwmon 已响应但无计数数据（可能刚重置统计周期）"
		return nil, out, nil
	}

	// 尽力补充主机名（失败不报错）
	hostnames := map[string]string{}
	if leases, err := backend.DHCPLeases(); err == nil {
		for _, l := range leases {
			if l.Hostname != "" && l.Hostname != "*" {
				hostnames[strings.ToLower(l.MAC)] = l.Hostname
			}
		}
	}

	for _, r := range rows {
		d := devTraffic{
			MAC:      strings.ToLower(r.Mac),
			Hostname: hostnames[strings.ToLower(r.Mac)],
			Conns:    r.Conns,
			RxMB:     mb(r.Rx),
			TxMB:     mb(r.Tx),
			TotalMB:  mb(r.Rx + r.Tx),
		}
		out.Devices = append(out.Devices, d)
	}
	sort.Slice(out.Devices, func(i, j int) bool {
		return out.Devices[i].TotalMB > out.Devices[j].TotalMB
	})
	out.Count = len(out.Devices)
	return nil, out, nil
}

// nlbwRowsByCLI 使用绝对路径调用 nlbwmon 自带的 /usr/sbin/nlbw（与 LuCI 的
// nlbwmon-action 一致），不受 MCP 进程 PATH 影响；按 MAC 聚合取累计字节数。
func nlbwRowsByCLI(ctx context.Context) ([]nlbwRow, error) {
	raw, err := backend.Run(ctx, 8*time.Second, "/usr/sbin/nlbw", "-c", "json", "-g", "mac")
	if err != nil {
		return nil, err
	}
	return parseNlbwJSON(raw)
}

// parseNlbwJSON 解析 `nlbw -c json -g mac` 的 {"columns":[...],"data":[[...]]}。
// 按列名定位，避免依赖列顺序；空统计返回空切片而非错误。
func parseNlbwJSON(raw string) ([]nlbwRow, error) {
	var doc struct {
		Columns []string            `json:"columns"`
		Data    [][]json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		return nil, fmt.Errorf("解析 nlbw JSON 失败: %w", err)
	}
	if len(doc.Columns) == 0 {
		return nil, fmt.Errorf("nlbw JSON 缺少 columns")
	}
	idx := make(map[string]int, len(doc.Columns))
	for i, name := range doc.Columns {
		idx[name] = i
	}
	for _, need := range []string{"mac", "rx_bytes", "tx_bytes"} {
		if _, ok := idx[need]; !ok {
			return nil, fmt.Errorf("nlbw JSON 缺少列 %s", need)
		}
	}
	get := func(row []json.RawMessage, name string) json.RawMessage {
		i, ok := idx[name]
		if !ok || i >= len(row) {
			return nil
		}
		return row[i]
	}
	rows := make([]nlbwRow, 0, len(doc.Data))
	for _, row := range doc.Data {
		rows = append(rows, nlbwRow{
			Mac:   jsonString(get(row, "mac")),
			Conns: jsonUint(get(row, "conns")),
			Rx:    jsonUint(get(row, "rx_bytes")),
			Tx:    jsonUint(get(row, "tx_bytes")),
		})
	}
	return rows, nil
}

func jsonString(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	return strings.Trim(string(raw), "\"")
}

func jsonUint(raw json.RawMessage) uint64 {
	if len(raw) == 0 {
		return 0
	}
	s := strings.Trim(strings.TrimSpace(string(raw)), "\"")
	v, _ := strconv.ParseUint(s, 10, 64)
	return v
}

func errNlbw(err error) error {
	return &simpleError{
		"nlbwmon 统计不可用（未安装 / 未运行 / 尚无统计数据库）: " + briefErr(err) +
			"；请确认 nlbwmon 已启用且 /usr/sbin/nlbw 与 /var/run/nlbwmon.sock 存在",
	}
}

// RegisterTraffic 注册 traffic 域工具。
func RegisterTraffic(s *mcp.Server) {
	mcp.AddTool(s, &mcp.Tool{
		Name:        "router.realtime_traffic",
		Description: "Sample /proc/net/dev twice (1s apart) and report per-interface rx/tx rate in KB/s (aggregate estimate). Takes ~1s.",
	}, realtimeTrafficHandler)
	mcp.AddTool(s, &mcp.Tool{
		Name:        "router.traffic_by_device",
		Description: "Per-device traffic totals (rx/tx MB) from nlbwmon via /usr/sbin/nlbw JSON (ubus fallback). Requires nlbwmon running; returns diagnostic guidance otherwise.",
	}, trafficByDeviceHandler)
}
