package netsched

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"strings"
	"time"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
)

// Collector 把 /connections 的活跃连接快照变成可回溯的事件流。
// 不做推断、不补猜测值；配置热读取，MCP 服务停用时 status 会如实降级。
type Collector struct {
	store  *Store
	active map[string]*activeConn
	rounds int
	fails  int
}

type activeConn struct {
	firstSeen, lastSeen int64
	firstUp, firstDown  int64
	lastUp, lastDown    int64
	ev                  ConnEvent
}

type deviceInfo struct {
	Name, IP, MAC, Dev, Link string
}

// StartCollector 在 serve 进程内起一个 goroutine；不新建 procd 服务、不新增监听端口。
func StartCollector(ctx context.Context) {
	// 重启后 tc 规则随内核丢失，但策略持久化在 /etc：先重建，避免页面显示"生效中"却无规则。
	go restoreIPLimits(ctx)
	c := &Collector{active: map[string]*activeConn{}}
	go c.loop(ctx)
}

// restoreIPLimits 在 serve 启动时重建所有未过期策略的 tc 规则，并清掉过期项。
// 只在后台执行一次，失败不影响采集器主流程。
func restoreIPLimits(ctx context.Context) {
	_, _ = expireRules(ctx)
	st := readIPLimitState()
	wans, err := Wans(ctx)
	if err != nil || len(wans) == 0 {
		return // WAN 尚未就绪时跳过；真机若需网络起来后恢复，可后续挂 hotplug。
	}
	live := map[string]bool{}
	for _, w := range wans {
		if w.Device != "" {
			live[w.Device] = true
		}
	}
	for _, r := range st.Rules {
		if !live[r.Iface] {
			continue // 策略记的出口已不存在，跳过，避免挂到错误设备。
		}
		tcRule(ctx, "add", r.Iface, r)
	}
}

func (c *Collector) loop(ctx context.Context) {
	for {
		cfg, err := Load(ctx)
		if err != nil {
			SetCollectorState("degraded", "配置读取失败")
		} else if !cfg.Enabled || !cfg.Collect {
			SetCollectorState("disabled", "采集总开关已关闭")
		} else {
			c.tick(ctx, cfg)
		}
		wait := 2 * time.Second
		if cfg.Freq > 0 {
			wait = time.Duration(cfg.Freq) * time.Second
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

func (c *Collector) tick(ctx context.Context, cfg Config) {
	d := DetectCached(ctx, cfg)
	client := NewClashClient(cfg, ReadSecret(ctx, cfg))
	conns, err := client.Connections(ctx)
	if err != nil {
		c.fails++
		if c.fails >= 3 {
			SetCollectorState("degraded", "Clash API 连续 3 次不可用，已降级（不重试风暴）")
		}
		return
	}
	c.fails = 0
	if c.store == nil {
		c.store = NewStore(d.PartReady)
		setSharedStore(c.store)
	} else if c.store.Disk() != d.PartReady {
		c.store = NewStore(d.PartReady)
		setSharedStore(c.store)
	}

	devs := buildDeviceIndex(ctx, cfg)
	now := time.Now()
	seen := map[string]bool{}
	fresh := []ConnEvent{}

	for _, cn := range conns {
		id := cn.ID
		if id == "" {
			id = fmt.Sprintf("ct-%s-%d-%d", cn.Metadata.SourceIP, int(cn.Metadata.SourcePort), int(cn.Metadata.DestPort))
		}
		seen[id] = true
		a, ok := c.active[id]
		if !ok {
			ev := buildEvent(ctx, cfg, d, cn, devs, now)
			if excluded(cfg, ev) {
				continue
			}
			c.active[id] = &activeConn{
				firstSeen: now.Unix(), lastSeen: now.Unix(),
				firstUp: cn.Upload, lastUp: cn.Upload,
				firstDown: cn.Download, lastDown: cn.Download,
				ev: ev,
			}
		} else {
			a.lastSeen = now.Unix()
			a.lastUp, a.lastDown = cn.Upload, cn.Download
			// 规则/链可能在连接生命周期内变化，取最后一次观测值。
			if cn.Rule != "" {
				a.ev.Rule = cn.Rule
			}
			if cn.RulePay != "" {
				a.ev.RulePay = cn.RulePay
			}
			// 首轮常只有空 chains、后几轮才带规则链；路径与出口必须随证据重算，
			// 否则连接关闭时仍留 unknown（真机实测约 1/3 事件因此丢路径）。
			if len(cn.Chains) > 0 && !sameStrings(cn.Chains, a.ev.Chains) {
				a.ev.Chains = append([]string(nil), cn.Chains...)
				a.ev.Unknowns = dropUnknown(a.ev.Unknowns, "chains")
				applyChainPath(&a.ev, d, cn)
			}
		}
	}

	// 本轮消失的 id → close 事件（最终累计差值）
	for id, a := range c.active {
		if seen[id] {
			continue
		}
		e := a.ev
		e.Closed, e.End, e.Ts = true, a.lastSeen, a.lastSeen
		e.Up, e.Down = delta(a.firstUp, a.lastUp), delta(a.firstDown, a.lastDown)
		e.Conf = Confidence(&e)
		fresh = append(fresh, e)
		delete(c.active, id)
	}

	// checkpoint：每 30 轮为仍活跃的连接写一条 open 快照，防崩溃丢数据。
	c.rounds++
	if c.rounds%30 == 0 {
		for _, a := range c.active {
			e := a.ev
			e.Closed, e.Ts, e.End = false, a.lastSeen, a.lastSeen
			e.Up, e.Down = delta(a.firstUp, a.lastUp), delta(a.firstDown, a.lastDown)
			e.Conf = Confidence(&e)
			fresh = append(fresh, e)
			a.firstUp, a.firstDown = a.lastUp, a.lastDown // 避免重复计数
			a.firstSeen = a.lastSeen
		}
	}

	if err := c.store.Append(fresh); err != nil {
		SetCollectorState("degraded", "日志写入失败："+err.Error())
		return
	}
	near, trimmed, _ := c.store.EnforceQuota(cfg.QuotaMB)
	_ = c.store.Cleanup(cfg.Keep)
	_ = c.store.WriteMeta(cfg.Keep, cfg.Freq, len(fresh))

	state := "running"
	note := fmt.Sprintf("活跃连接 %d，本轮事件 %d，捕获率受 %ds 采样限制", len(c.active), len(fresh), cfg.Freq)
	if !c.store.Disk() {
		state = "memory_only"
		note += "；分区未 ready，仅内存环形 24h，未写 overlay"
	}
	if near {
		note += "；日志接近配额，建议下调保留期或上调 quota_mb"
	}
	if trimmed > 0 {
		note += fmt.Sprintf("；日志已被裁剪（删除 %d 个最老分片）", trimmed)
	}
	SetCollectorState(state, note)
}

func delta(first, last int64) int64 {
	if last < first {
		return 0
	}
	return last - first
}

// excluded 在采集层过滤，命中即不采集、不落盘、不展示；历史记录不追溯删除。
func excluded(cfg Config, e ConnEvent) bool {
	for _, x := range cfg.ExcludeDev {
		x = strings.TrimSpace(x)
		if x == "" {
			continue
		}
		if strings.EqualFold(x, e.Dev) || x == e.DevIP {
			return true
		}
	}
	for _, x := range cfg.ExcludeDomain {
		x = strings.TrimSpace(x)
		if x == "" {
			continue
		}
		if e.Host == x || strings.HasSuffix(e.Host, "."+x) || strings.HasSuffix(e.Host, x) {
			return true
		}
	}
	return false
}

// buildDeviceIndex 合并 DHCP 租约、ARP 与无线客户端，按源 IP 索引。
func buildDeviceIndex(ctx context.Context, cfg Config) map[string]deviceInfo {
	out := map[string]deviceInfo{}
	leases, _ := backend.DHCPLeases()
	macName := map[string]string{}
	for _, l := range leases {
		name := l.Hostname
		if name == "" || name == "*" {
			name = l.IP
		}
		macName[strings.ToLower(l.MAC)] = name
		out[l.IP] = deviceInfo{Name: name, IP: l.IP, MAC: l.MAC, Link: "unknown"}
	}
	arps, _ := backend.ARPTable()
	for _, a := range arps {
		d, ok := out[a.IP]
		if !ok {
			d = deviceInfo{Name: a.IP, IP: a.IP}
		}
		d.MAC, d.Dev = a.MAC, a.Dev
		if d.Link == "" || d.Link == "unknown" {
			d.Link = "wired"
		}
		if n, ok := macName[strings.ToLower(a.MAC)]; ok {
			d.Name = n
		}
		out[a.IP] = d
	}
	if !cfg.WiFi {
		for ip, d := range out {
			d.Link = "unknown"
			out[ip] = d
		}
		return out
	}
	wireless := wirelessMACs(ctx)
	for ip, d := range out {
		if _, ok := wireless[strings.ToLower(d.MAC)]; ok {
			d.Link = "wifi"
			out[ip] = d
		}
	}
	return out
}

func wirelessMACs(ctx context.Context) map[string]bool {
	res := map[string]bool{}
	s, err := backend.Run(ctx, 3*time.Second, "ubus", "call", "iwinfo", "devices")
	if err != nil {
		return res
	}
	var d struct {
		Devices []string `json:"devices"`
	}
	if json.Unmarshal([]byte(s), &d) != nil {
		return res
	}
	for _, dev := range d.Devices {
		arg, err := json.Marshal(map[string]string{"device": dev})
		if err != nil {
			continue
		}
		a, err := backend.Run(ctx, 2*time.Second, "ubus", "call", "iwinfo", "assoclist", string(arg))
		if err != nil {
			continue
		}
		var al struct {
			Results []struct {
				MAC string `json:"mac"`
			} `json:"results"`
		}
		if json.Unmarshal([]byte(a), &al) == nil {
			for _, r := range al.Results {
				res[strings.ToLower(r.MAC)] = true
			}
		}
	}
	return res
}

func isFakeIP(s string) bool {
	ip := net.ParseIP(s)
	if ip == nil {
		return false
	}
	_, cidr, err := net.ParseCIDR("198.18.0.0/15")
	return err == nil && cidr.Contains(ip)
}

// egressFor 尽力判定多 WAN 出口：真实目的 IP 走 ip route get，匹配 wans[].device。
// 判不出返回空字符串，绝不按轮询或哈希伪造。
func egressFor(ctx context.Context, dip string, wans []Wan) string {
	if dip == "" || isFakeIP(dip) || net.ParseIP(dip) == nil {
		return ""
	}
	s, err := backend.Run(ctx, 2*time.Second, "ip", "route", "get", dip)
	if err != nil {
		return ""
	}
	f := strings.Fields(s)
	dev := ""
	for i := range f {
		if f[i] == "dev" && i+1 < len(f) {
			dev = f[i+1]
			break
		}
	}
	if dev == "" {
		return ""
	}
	for _, w := range wans {
		if w.Device == dev {
			return w.Name
		}
	}
	return ""
}

func buildEvent(ctx context.Context, cfg Config, d DetectResult, cn Connection, devs map[string]deviceInfo, now time.Time) ConnEvent {
	md := cn.Metadata
	e := ConnEvent{
		Ts: now.Unix(), Ms: now.Nanosecond() / 1e6, ID: cn.ID,
		DevIP: md.SourceIP, SP: int(md.SourcePort),
		Host: md.Host, DIP: md.DestIP, DP: int(md.DestPort),
		Rule: cn.Rule, RulePay: cn.RulePay, Chains: cn.Chains,
		Path: "unknown", Src: "clash", Conf: "unknown",
	}
	if e.ID == "" {
		e.ID = fmt.Sprintf("ct-%s-%d-%d", md.SourceIP, e.SP, e.DP)
	}
	if di, ok := devs[md.SourceIP]; ok {
		e.Dev, e.Link, e.Iface = di.Name, di.Link, di.Dev
	}
	if e.Host != "" {
		e.HostSrc = "sniffer"
	} else {
		e.HostSrc = "unknown"
		addUnknown(&e, "domain")
	}
	e.FakeIP = isFakeIP(e.DIP)
	if e.FakeIP {
		addUnknown(&e, "real_destination_ip")
	}
	if e.DIP == "" {
		addUnknown(&e, "destination_ip")
	}

	applyChainPath(&e, d, cn)
	switch d.Mode {
	case "multiwan":
		if !cfg.MultiWAN {
			addUnknown(&e, "egress_disabled")
			break
		}
		if g := egressFor(ctx, e.DIP, d.Wans); g != "" {
			e.Egress, e.Path = g, "wan"
		} else {
			addUnknown(&e, "egress")
		}
	case "minimal":
		addUnknown(&e, "path")
	}
	e.Conf = Confidence(&e)
	return e
}

// applyChainPath 按 Mihomo /connections 的 chains 实际顺序判定路径与末跳。
// chains[0] 是最终选中的节点或 DIRECT，chains[len-1] 是最外层策略组；
// 早期取末位把「DIRECT,🎯 绕过代理,🍎 苹果服务」误判为代理链末跳「🍎 苹果服务」，
// 导致真机 24h 5200 条事件里只有 3 条被判成直连、直连列长期为空（2026-12-19 实测）。
func applyChainPath(e *ConnEvent, d DetectResult, cn Connection) {
	if d.Mode != "full" {
		return // multiwan 的出口由 egressFor 实测路由判定，minimal 明确标未知
	}
	chains := cn.Chains
	if len(chains) == 0 {
		e.Path, e.Egress = "unknown", ""
		addUnknown(e, "chains")
		return
	}
	hop := chains[0]
	e.Egress = hop
	if hop == "DIRECT" {
		e.Path = "direct"
	} else {
		e.Path = "openclash"
	}
	e.Chains = append([]string(nil), chains...)
	e.Unknowns = dropUnknown(e.Unknowns, "chains")
}

func sameStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func dropUnknown(u []string, s string) []string {
	out := u[:0]
	for _, x := range u {
		if x != s {
			out = append(out, x)
		}
	}
	return out
}
