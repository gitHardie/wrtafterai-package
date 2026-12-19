package netsched

import (
	"context"
	"sort"
	"strings"
	"time"
)

type FlowNode struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Kind  string `json:"kind"`
	Size  int    `json:"size"`
	Color string `json:"color"`
}

type FlowLink struct {
	From  string  `json:"from"`
	To    string  `json:"to"`
	Rate  float64 `json:"rate"`
	Width float64 `json:"width"`
	Color string  `json:"color"`
	Dash  bool    `json:"dash"`
	Label string  `json:"label"`
}

const (
	colorKnown   = "#2DD4FF"
	colorAlert   = "#FF7A29"
	colorUnknown = "#6B7686"
)

func rangeSeconds(r string) int64 {
	switch r {
	case "10min":
		return 600
	case "6h":
		return 21600
	case "7d":
		return 604800
	case "24h":
		return 86400
	default:
		return 3600
	}
}

// FlowView 供总览一次聚合：节点/链路/指标/事件/服务状态，出口节点由 wans[] 动态生成。
func FlowView(ctx context.Context, c Config, rng string) map[string]any {
	d := DetectCached(ctx, c)
	state, note := GetCollectorState()
	store := SharedStore(d.PartReady)
	since := time.Now().Unix() - rangeSeconds(rng)
	rows, err := store.Read(since, 0)
	if err != nil {
		rows = []ConnEvent{}
	}
	nodes := []FlowNode{}
	links := []FlowLink{}
	byDev := map[string]float64{}
	byPath := map[string]float64{}
	var totalDown, totalUp float64
	unknown := 0
	for _, e := range rows {
		mb := float64(e.Down+e.Up) / 1048576
		totalDown += float64(e.Down) / 1048576
		totalUp += float64(e.Up) / 1048576
		name := e.Dev
		if name == "" {
			name = e.DevIP
		}
		if name == "" {
			name = "未知设备"
		}
		byDev[name] += mb
		byPath[pathKey(e)] += mb
		if e.Path == "unknown" {
			unknown++
		}
	}
	// 设备节点：设备多时取 Top N + 其他设备，控制渲染量。
	devSorted := []Bar{}
	for k, v := range byDev {
		devSorted = append(devSorted, Bar{Name: k, Value: v})
	}
	sort.Slice(devSorted, func(i, j int) bool { return devSorted[i].Value > devSorted[j].Value })
	top := devSorted
	if len(top) > 8 {
		top = top[:8]
	}
	for _, dv := range top {
		nodes = append(nodes, FlowNode{ID: "dev:" + dv.Name, Label: dv.Name, Kind: "device", Size: 1 + int(dv.Value/10), Color: colorKnown})
	}
	nodes = append(nodes, FlowNode{ID: "br-lan", Label: "br-lan", Kind: "lan", Size: 3, Color: colorKnown})

	// 路径与出口节点：全部来自 wans[] / path 语义类别，不写死 WAN1/WAN2。
	paths := []string{}
	switch d.Mode {
	case "full":
		paths = []string{"OpenClash", "直连", "未知"}
	case "multiwan":
		for _, w := range d.Wans {
			paths = append(paths, w.Name)
		}
		paths = append(paths, "出口未知")
	default:
		paths = []string{"未知"}
	}
	pathColor := func(k string) string {
		if k == "未知" || k == "出口未知" {
			return colorUnknown
		}
		if k == "OpenClash" || strings.Contains(k, "WAN") {
			return colorAlert
		}
		return colorKnown
	}
	for _, k := range paths {
		id := "path:" + k
		v := byPath[k]
		nodes = append(nodes, FlowNode{ID: id, Label: k, Kind: "path", Size: 2 + int(v/20), Color: pathColor(k)})
		links = append(links, FlowLink{From: "br-lan", To: id, Rate: v, Width: 1 + v/20, Color: pathColor(k), Dash: k == "未知" || k == "出口未知", Label: k})
	}
	for _, dv := range top {
		links = append(links, FlowLink{From: "dev:" + dv.Name, To: "br-lan", Rate: dv.Value, Width: 1 + dv.Value/20, Color: colorKnown, Label: dv.Name})
	}
	// 出口节点（多 WAN）：N 个动态生成
	if d.Mode == "multiwan" {
		for _, w := range d.Wans {
			nodes = append(nodes, FlowNode{ID: "egress:" + w.Name, Label: w.Name, Kind: "egress", Size: 2, Color: colorKnown})
			links = append(links, FlowLink{From: "path:" + w.Name, To: "egress:" + w.Name, Rate: byPath[w.Name], Width: 1 + byPath[w.Name]/20, Color: colorKnown, Label: w.Device})
		}
	}

	events := rows
	if len(events) > 20 {
		events = events[len(events)-20:]
	}
	if c.Mask {
		events = maskRows(events)
	}
	unknownRatio := 0.0
	if len(rows) > 0 {
		unknownRatio = float64(unknown) / float64(len(rows))
	}
	return map[string]any{
		"success": true, "mode": d.Mode, "wans": d.Wans, "wan_count": d.WanCount,
		"nodes": nodes, "links": links,
		"metrics": []map[string]any{
			{"name": "下行 MB", "value": totalDown},
			{"name": "上行 MB", "value": totalUp},
			{"name": "设备数", "value": len(byDev)},
			{"name": "事件数", "value": len(rows)},
			{"name": "未知路径占比", "value": unknownRatio},
		},
		"events": events,
		"service_state": []map[string]any{
			{"name": "采集器", "value": state, "note": note},
			{"name": "数据分区", "value": map[string]string{"ready": "分区可用", "overlay_only": "仅内存环形"}[partitionName(d.PartReady)]},
			{"name": "运行模式", "value": d.Mode},
		},
		"legend": map[string]string{"width": "吞吐（对数刻度）", "particle": "速率", "cyan": "已判定", "ember": "异常/拥塞", "gray_dash": "路径不可判定"},
		"note":   "捕获率受采集频率限制，不构成完整流量审计；fake-ip 流量标「代理路径 · 真实目的地未知」",
		"at":     time.Now().Unix(),
	}
}

func partitionName(ready bool) string {
	if ready {
		return "ready"
	}
	return "overlay_only"
}
