package netsched

import (
	"context"
	"net"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
)

// 总览五阶段流向图的渲染上限：阶段位置固定、按流量排序，避免节点过多导致图不可读。
const (
	maxFlowDevNodes   = 10
	maxFlowDestNodes  = 6
	maxFlowChainNodes = 2
	maxFocusDestNodes = 8
	maxFocusSeconds   = 30
	maxFlowViaNodes   = 3
	maxFlowEgressReps = 2
	maxEgressNodes    = 6
)

type FlowNode struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Kind  string `json:"kind"`
	Size  int    `json:"size"`
	Color string `json:"color"`
	// Bytes/Conns 让节点能直接显示关键流量，不再只是演示动画；
	// FilterField/FilterKey 让点击节点能下钻到回溯审计的同源 query 结果。
	Bytes       float64 `json:"bytes"`
	Conns       int     `json:"conns"`
	FilterField string  `json:"filter_field,omitempty"`
	FilterKey   string  `json:"filter_key,omitempty"`
	Sub         string  `json:"sub,omitempty"`    // 节点内第二行固定徽标槽，不与连线标签争位置
	Stage       int     `json:"stage"`            // 0 客户端 1 LAN 入端口 2 路径判定 3 出口/链 4 目的
	Dev         string  `json:"dev,omitempty"`    // 客户端节点关联的主机名/标识，供 hover 聚焦
	IP          string  `json:"dev_ip,omitempty"` // 客户端真实 IPv4（与主机名分离），供按 IP 限流使用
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

// FocusVia 是「一个目的节点 → 某个出口/链」的实测归属；同一域名可同时走代理与直连。
type FocusVia struct {
	ID    string  `json:"id"`
	MB    float64 `json:"mb"`
	Conns int     `json:"conns"`
}

// FocusDest 是「某个源地址 → 某个目的节点」的预聚合，Last 供前端按 1~5 秒时间窗即时过滤。
// 拓扑邻接关系在后端一次算好，前端 hover 只切样式，不逐帧重算。
type FocusDest struct {
	Key    string     `json:"key"`
	Label  string     `json:"label"`
	Path   string     `json:"path"`
	Egress string     `json:"egress,omitempty"`
	Via    string     `json:"via,omitempty"`  // 兼容旧前端：取 Vias 中吞吐最大的一个
	Vias   []FocusVia `json:"vias,omitempty"` // 全部实测出口，前端逐条连线
	MB     float64    `json:"mb"`
	Conns  int        `json:"conns"`
	Last   int64      `json:"last"`
}

const (
	colorKnown   = "#2DD4FF"
	colorAlert   = "#FF7A29"
	colorUnknown = "#6B7686"
)

type flowStat struct {
	MB    float64
	Count int
}

type focusStat struct {
	MB    float64
	Conns int
	Last  int64
	Path  string
	Egres string
	Label string
	Vias  map[string]*FocusVia
}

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

// lanBridge 从 network.interface dump 取 LAN 的逻辑设备，并从 /sys 读桥成员物理端口。
// 拿不到就返回空端口，由调用方标「逻辑桥」，禁止猜 eth0/eth1。
func lanBridge(ctx context.Context) (string, []string) {
	var d ifaceDump
	if err := backend.UbusCall(ctx, "network.interface", "dump", nil, &d); err != nil {
		return "", nil
	}
	for _, it := range d.Interface {
		if it.Interface != "lan" {
			continue
		}
		b := it.L3Device
		if b == "" {
			b = it.Device
		}
		if b == "" || strings.ContainsAny(b, "/.") {
			return b, nil
		}
		entries, err := os.ReadDir("/sys/class/net/" + b + "/brif")
		if err != nil {
			return b, nil
		}
		ports := []string{}
		for _, e := range entries {
			if e.Name() != "" {
				ports = append(ports, e.Name())
			}
		}
		sort.Strings(ports)
		return b, ports
	}
	return "", nil
}

func wanDevice(w Wan) string {
	if w.Device != "" {
		return w.Device
	}
	return w.Name
}

const unknownEgressID = "egress:出口未知"

// egressNodeID 把一条事件归到第 3 阶段（物理出口 / 代理链）节点，不写死 WAN 数量。
// 无证据时明确落「出口未知」，绝不把首块 WAN 当兜底出口（早期实现让未知路径全部挂到 eth1）。
func egressNodeID(e ConnEvent, d DetectResult) string {
	if d.Mode == "multiwan" && e.Path == "wan" && e.Egress != "" {
		for _, w := range d.Wans {
			if w.Name == e.Egress {
				return "egress:" + wanDevice(w)
			}
		}
		return unknownEgressID
	}
	if d.Mode == "full" {
		switch e.Path {
		case "openclash":
			if e.Egress != "" && e.Egress != "DIRECT" {
				return "chain:" + e.Egress // Egress 已由采集器改为 chains[0] 真实末跳
			}
		case "direct":
			// full 只在单 WAN 时成立，DIRECT 绕过代理后必然从这块实测物理口出网。
			if len(d.Wans) == 1 {
				return "egress:" + wanDevice(d.Wans[0])
			}
		}
	}
	return unknownEgressID
}

func destLabel(e ConnEvent) string {
	if e.Host != "" {
		return e.Host
	}
	if e.DIP != "" && !e.FakeIP {
		return e.DIP
	}
	if e.DIP != "" {
		return "真实目的地未知"
	}
	return "目的未知"
}

// toFocusDest 把一个目的节点的聚合结果变成前端契约：via 取吞吐最大的出口，
// vias 保留全部实测出口（Top N），排序带标签字典序兜底，结果可复现。
func toFocusDest(k string, s *focusStat) FocusDest {
	vias := []FocusVia{}
	for _, v := range s.Vias {
		vias = append(vias, *v)
	}
	sort.Slice(vias, func(i, j int) bool {
		if vias[i].MB != vias[j].MB {
			return vias[i].MB > vias[j].MB
		}
		if vias[i].Conns != vias[j].Conns {
			return vias[i].Conns > vias[j].Conns
		}
		return vias[i].ID < vias[j].ID
	})
	if len(vias) > maxFlowViaNodes {
		vias = vias[:maxFlowViaNodes]
	}
	via := ""
	if len(vias) > 0 {
		via = vias[0].ID
	}
	return FocusDest{Key: k, Label: s.Label, Path: s.Path,
		Egress: s.Egres, Via: via, Vias: vias, MB: s.MB, Conns: s.Conns, Last: s.Last}
}

func sortFocusDests(list []FocusDest) {
	sort.Slice(list, func(i, j int) bool {
		if list[i].MB != list[j].MB {
			return list[i].MB > list[j].MB
		}
		if list[i].Conns != list[j].Conns {
			return list[i].Conns > list[j].Conns
		}
		return list[i].Key < list[j].Key
	})
}

// withEgressRepresentatives 保证第 3 阶段每个有实测流量的出口/链至少带一个目的节点。
// 直连 / DNS / 推送类连接多、字节少，只按吞吐取全局 Top N 会让直连目的整列消失。
func withEgressRepresentatives(list []FocusDest, global map[string]*focusStat, byEg map[string]map[string]*focusStat, egressKnown map[string]string, limit int) []FocusDest {
	if limit <= 0 || len(byEg) == 0 {
		return list
	}
	egs := []string{}
	for id := range byEg {
		if _, ok := egressKnown[id]; ok {
			egs = append(egs, id)
		}
	}
	sort.Strings(egs)
	reps := 0
	for _, id := range egs {
		if reps >= maxFlowEgressReps {
			break
		}
		seen := map[string]bool{}
		covered := map[string]bool{}
		for _, x := range list {
			seen[x.Key] = true
			for _, v := range x.Vias {
				covered[v.ID] = true
			}
		}
		if covered[id] {
			continue
		}
		cand := []FocusDest{}
		for k, s := range byEg[id] {
			if !seen[k] {
				cand = append(cand, toFocusDest(k, s))
			}
		}
		sortFocusDests(cand)
		if len(cand) == 0 {
			continue
		}
		// 用该目的在全量聚合上的 vias 覆盖，避免代表目的只画单条出口。
		x := cand[0]
		if g := global[x.Key]; g != nil {
			x = toFocusDest(x.Key, g)
		}
		if len(list) >= limit {
			list = list[:limit-1] // 挤掉吞吐最低的一个全局目的，给小流量出口留位置
		}
		list = append(list, x)
		reps++
	}
	sortFocusDests(list)
	return list
}

// flowFocus 一次遍历同时产出全局目的 Top N 与「按源地址预聚合」的 hover 聚焦索引。
// globalSince 与前三阶段共用同一个 range 时间窗；focusSince 固定 30s 供 1/3/5s 即时过滤，
// 避免「1 小时的链路 + 30 秒的目的节点」混尺度。
func flowFocus(rows []ConnEvent, d DetectResult, egressKnown map[string]string, fallback string, globalSince, focusSince int64) ([]FocusDest, map[string][]FocusDest) {
	global := map[string]*focusStat{}
	byDev := map[string]map[string]*focusStat{}
	globalByEg := map[string]map[string]*focusStat{}
	add := func(m map[string]*focusStat, label string, e ConnEvent, via string, mb float64) {
		s := m[label]
		if s == nil {
			s = &focusStat{Label: label, Path: pathKey(e), Egres: e.Egress, Vias: map[string]*FocusVia{}}
			m[label] = s
		}
		s.MB += mb
		s.Conns++
		if e.Ts > s.Last {
			s.Last = e.Ts
		}
		v := s.Vias[via]
		if v == nil {
			v = &FocusVia{ID: via}
			s.Vias[via] = v
		}
		v.MB += mb
		v.Conns++
	}
	for _, e := range rows {
		if e.Ts < globalSince && e.Ts < focusSince {
			continue
		}
		dev := e.Dev
		if dev == "" {
			dev = e.DevIP
		}
		if dev == "" {
			dev = "未知设备"
		}
		label := destLabel(e)
		mb := float64(e.Down+e.Up) / 1048576
		via := egressNodeID(e, d)
		if _, ok := egressKnown[via]; !ok {
			via = fallback
		}
		if e.Ts >= globalSince {
			add(global, label, e, via, mb)
			m := globalByEg[via]
			if m == nil {
				m = map[string]*focusStat{}
				globalByEg[via] = m
			}
			add(m, label, e, via, mb)
		}
		if e.Ts >= focusSince {
			m := byDev[dev]
			if m == nil {
				m = map[string]*focusStat{}
				byDev[dev] = m
			}
			add(m, label, e, via, mb)
		}
	}
	toList := func(m map[string]*focusStat, limit int) []FocusDest {
		list := []FocusDest{}
		for k, s := range m {
			list = append(list, toFocusDest(k, s))
		}
		sortFocusDests(list)
		if len(list) > limit {
			list = list[:limit]
		}
		return list
	}
	focus := map[string][]FocusDest{}
	for dev, m := range byDev {
		focus[dev] = toList(m, maxFocusDestNodes)
	}
	return withEgressRepresentatives(toList(global, maxFlowDestNodes), global, globalByEg, egressKnown, maxFlowDestNodes), focus
}

// FlowView 供总览一次聚合：五阶段节点/链路/指标/事件/服务状态 + hover 聚焦索引。
func FlowView(ctx context.Context, c Config, rng string) map[string]any {
	d := DetectCached(ctx, c)
	state, note := GetCollectorState()
	store := SharedStore(d.PartReady)
	now := time.Now().Unix()
	since := now - rangeSeconds(rng)
	rows, err := store.Read(since, 0)
	if err != nil {
		rows = []ConnEvent{}
	}
	bridge, ports := lanBridge(ctx)

	nodes := []FlowNode{}
	links := []FlowLink{}
	byDev := map[string]*flowStat{}
	devIPByName := devIPIndex(rows) // 设备名(主机名) → 真实 IPv4，供按 IP 限流
	byPath := map[string]*flowStat{}
	byEgress := map[string]*flowStat{}
	byPathEgress := map[string]*flowStat{}
	chainGroup := map[string]string{}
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
		addStat(byDev, name, mb)
		addStat(byPath, pathKey(e), mb)
		eg := egressNodeID(e, d)
		addStat(byEgress, eg, mb)
		addStat(byPathEgress, pathKey(e)+"\x00"+eg, mb)
		if strings.HasPrefix(eg, "chain:") && len(e.Chains) > 1 {
			chainGroup[eg] = e.Chains[len(e.Chains)-1] // 最外层策略组，仅作节点副标题
		}
		if e.Path == "unknown" {
			unknown++
		}
	}

	// 阶段 0：客户端，按流量取 Top N，完整列表在回溯审计里。
	devSorted := []Bar{}
	for k, v := range byDev {
		devSorted = append(devSorted, Bar{Name: k, Value: v.MB, Count: v.Count})
	}
	sort.Slice(devSorted, func(i, j int) bool { return devSorted[i].Value > devSorted[j].Value })
	top := devSorted
	if len(top) > maxFlowDevNodes {
		top = top[:maxFlowDevNodes]
	}
	lanID := ""
	for _, dv := range top {
		nodes = append(nodes, FlowNode{
			ID: "dev:" + dv.Name, Label: dv.Name, Kind: "device", Stage: 0, Dev: dv.Name,
			IP:   devIPByName[dv.Name],
			Size: 1 + int(dv.Value/10), Color: colorKnown,
			Bytes: dv.Value, Conns: dv.Count, FilterField: "dev", FilterKey: dv.Name,
		})
	}

	// 阶段 1：LAN 入端口。优先写实测物理端口，读不到就明确标逻辑桥。
	lanLabel, lanSub := "LAN 未知", "未读到 LAN 接口"
	if len(ports) > 0 {
		lanLabel = ports[0]
		if len(ports) > 1 {
			lanLabel += " +" + itoa(len(ports)-1)
		}
		lanSub = "物理端口 · 桥 " + bridge
	} else if bridge != "" {
		lanLabel = bridge
		lanSub = "逻辑桥 · 未读到成员端口"
	}
	lanID = "lan:" + lanLabel
	nodes = append(nodes, FlowNode{
		ID: lanID, Label: lanLabel, Kind: "lan", Stage: 1,
		Size: 3, Color: colorKnown, Bytes: totalDown + totalUp, Conns: len(rows), Sub: lanSub,
	})

	// 阶段 2：路径判定，类别来自 mode / wans[]，不写死 WAN1/WAN2。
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
	pathFilter := func(k string) (string, string) {
		switch k {
		case "OpenClash":
			return "path", "openclash"
		case "直连":
			return "path", "direct"
		case "未知", "出口未知":
			return "path", "unknown"
		}
		if d.Mode == "multiwan" {
			for _, w := range d.Wans {
				if w.Name == k {
					return "path", "wan:" + w.Name
				}
			}
		}
		return "", ""
	}
	for _, k := range paths {
		id := "path:" + k
		v := flowMB(byPath, k)
		field, key := pathFilter(k)
		nodes = append(nodes, FlowNode{
			ID: id, Label: k, Kind: "path", Stage: 2,
			Size: 2 + int(v/20), Color: pathColor(k),
			Bytes: v, Conns: flowCount(byPath, k), FilterField: field, FilterKey: key,
		})
		// 只有真实存在事件的类别才画线：零事件类别保留节点（显示 0 连接），不再画幽灵线。
		if flowCount(byPath, k) > 0 {
			links = append(links, FlowLink{From: lanID, To: id, Rate: v,
				Width: 1 + v/20, Color: pathColor(k), Dash: k == "未知" || k == "出口未知", Label: k})
		}
	}
	for _, dv := range top {
		links = append(links, FlowLink{From: "dev:" + dv.Name, To: lanID,
			Rate: dv.Value, Width: 1 + dv.Value/20, Color: colorKnown, Label: dv.Name})
	}

	// 阶段 3：物理出口 / 代理链。任何模式都生成，不再只在 multiwan 下出现。
	egressSub := map[string]string{}
	egressLabel := map[string]string{}
	egressFilter := map[string][2]string{}
	for _, w := range d.Wans {
		id := "egress:" + wanDevice(w)
		egressLabel[id] = wanDevice(w)
		egressSub[id] = "物理出口 · " + w.Name + " (" + w.Proto + ")"
		// 点击事件要落到真实可筛的字段：multiwan 用 wan:接口名，单 WAN 直连用 path=direct。
		if d.Mode == "multiwan" {
			egressFilter[id] = [2]string{"path", "wan:" + w.Name}
		} else {
			egressFilter[id] = [2]string{"path", "direct"}
		}
	}
	if len(egressLabel) == 0 {
		id := "egress:出口未知"
		egressLabel[id], egressSub[id] = "出口未知", "未检测到 WAN 物理端口"
	}
	// 代理链末跳单独成节点，Top 2，避免第 3 阶段拥挤。
	chainCandidates := []Bar{}
	for id, s := range byEgress {
		if strings.HasPrefix(id, "chain:") {
			chainCandidates = append(chainCandidates, Bar{Name: id, Value: s.MB})
		}
	}
	sort.Slice(chainCandidates, func(i, j int) bool { return chainCandidates[i].Value > chainCandidates[j].Value })
	if len(chainCandidates) > maxFlowChainNodes {
		chainCandidates = chainCandidates[:maxFlowChainNodes]
	}
	for _, ch := range chainCandidates {
		egressLabel[ch.Name] = strings.TrimPrefix(ch.Name, "chain:")
		egressSub[ch.Name] = "代理链末跳 · OpenClash"
		if g := chainGroup[ch.Name]; g != "" {
			egressSub[ch.Name] += " · 组 " + g
		}
	}
	// 有判不出出口的事件时补一个明确节点，不让它们悄悄挂到某块物理网卡上。
	if flowCount(byEgress, unknownEgressID) > 0 {
		egressLabel[unknownEgressID] = "出口未知"
		egressSub[unknownEgressID] = "路径/出口证据不足 · 不推定物理网卡"
	}
	egressIDs := []string{}
	for id := range egressLabel {
		if id != unknownEgressID {
			egressIDs = append(egressIDs, id)
		}
	}
	sort.Strings(egressIDs)
	if len(egressIDs) > maxEgressNodes-1 {
		egressIDs = egressIDs[:maxEgressNodes-1]
	}
	if _, ok := egressLabel[unknownEgressID]; ok {
		egressIDs = append(egressIDs, unknownEgressID)
	}
	egressKnown := map[string]string{}
	for _, id := range egressIDs {
		egressKnown[id] = egressLabel[id]
		v := flowMB(byEgress, id)
		col := colorKnown
		if strings.Contains(id, "未知") {
			col = colorUnknown
		} else if strings.HasPrefix(id, "chain:") {
			col = colorAlert
		}
		sub := egressSub[id]
		if id != unknownEgressID && !strings.HasPrefix(id, "chain:") && flowCount(byPathEgress, "直连\x00"+id) > 0 {
			sub += " · 直连经此出口"
		}
		field, key := "", ""
		if id != unknownEgressID {
			if f, ok := egressFilter[id]; ok {
				field, key = f[0], f[1]
			} else {
				field, key = "egress", egressLabel[id] // 代理链末跳，e.Egress 就是该值
			}
		}
		nodes = append(nodes, FlowNode{
			ID: id, Label: egressLabel[id], Kind: "egress", Stage: 3,
			Size: 2, Color: col, Bytes: v, Conns: flowCount(byEgress, id), Sub: sub,
			FilterField: field, FilterKey: key,
		})
	}
	// 路径 → 出口/链：按事件条数判定，零字节但有连接的路径同样要连线，不给「猜出来的」边。
	for _, k := range paths {
		for _, id := range egressIDs {
			s := byPathEgress[k+"\x00"+id]
			if s == nil || s.Count == 0 {
				continue
			}
			v := s.MB
			links = append(links, FlowLink{From: "path:" + k, To: id, Rate: v,
				Width: 1 + v/20, Color: pathColor(k),
				Dash: k == "未知" || k == "出口未知" || id == unknownEgressID, Label: k})
		}
	}

	// 阶段 4：目的节点 + hover 聚焦索引。两者共用同一份事件聚合。
	shown := rows
	if c.Mask {
		shown = maskRows(rows)
	}
	fallback := ""
	if _, ok := egressKnown[unknownEgressID]; ok {
		fallback = unknownEgressID // 出口节点被上限截断时也不猜某个具体出口
	} else if len(egressIDs) > 0 {
		fallback = egressIDs[0]
	}
	destinations, focus := flowFocus(shown, d, egressKnown, fallback, since, now-maxFocusSeconds)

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
		"stages":        []string{"客户端 · 源 IP", "LAN 入端口", "路径判定", "物理出口 / 链", "目的节点"},
		"lan_bridge":    bridge,
		"lan_ports":     ports,
		"destinations":  destinations,
		"focus":         focus,
		"focus_max_sec": maxFocusSeconds,
		"dev_total":     len(devSorted),
		"dev_shown":     len(top),
		"dev_limit":     maxFlowDevNodes,
		"total_down_mb": totalDown,
		"total_up_mb":   totalUp,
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
		"note":   "捕获率受采集频率限制，不构成完整流量审计；线宽只编码吞吐，DNS/推送类直连连接多、字节小，线条细但保留出口与目的节点；fake-ip 流量标「代理路径 · 真实目的地未知」",
		"at":     now,
	}
}

// devIPIndex 建立「设备名(主机名) → 真实 IPv4」映射，供按 IP 限流使用。
// 只收录合法单播 IPv4：DHCP 主机名可能是任意字符串，绝不能把它当作限速目标。
func devIPIndex(rows []ConnEvent) map[string]string {
	out := map[string]string{}
	for _, e := range rows {
		if e.DevIP == "" {
			continue
		}
		ip := net.ParseIP(e.DevIP)
		if ip == nil || ip.To4() == nil {
			continue
		}
		v4 := ip.To4()
		if v4[0] == 0 || v4[0] >= 224 || v4[0] == 127 {
			continue
		}
		name := e.Dev
		if name == "" {
			name = e.DevIP
		}
		if name == "" || out[name] != "" {
			continue
		}
		out[name] = e.DevIP
	}
	return out
}

func addStat(m map[string]*flowStat, k string, mb float64) {
	s := m[k]
	if s == nil {
		s = &flowStat{}
		m[k] = s
	}
	s.MB += mb
	s.Count++
}

func flowMB(m map[string]*flowStat, k string) float64 {
	if s := m[k]; s != nil {
		return s.MB
	}
	return 0
}

func flowCount(m map[string]*flowStat, k string) int {
	if s := m[k]; s != nil {
		return s.Count
	}
	return 0
}

func partitionName(ready bool) string {
	if ready {
		return "ready"
	}
	return "overlay_only"
}
