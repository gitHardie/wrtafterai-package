package netsched

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
)

// ---- 检测结果结构（与 ucode detect/status 契约一致） ----

// Wan 是运行时枚举出来的一个带默认路由的逻辑 WAN 接口。
// 出口标识用逻辑接口名，不假设命名规律、不假设数量上限。
type Wan struct {
	Name       string `json:"name"`
	Device     string `json:"device"`
	Up         bool   `json:"up"`
	Proto      string `json:"proto"`
	RouteTable string `json:"route_table,omitempty"`
}

// Check 是一项能力检测，失败时如实标未启用并降级。
type Check struct {
	ID     string `json:"id"`
	On     bool   `json:"on"`
	Meta   any    `json:"meta,omitempty"`
	Source string `json:"source"`
	Impact string `json:"impact"`
}

// DetectResult 是 detect 方法的完整返回。
type DetectResult struct {
	Success      bool     `json:"success"`
	Checks       []Check  `json:"checks"`
	WanCount     int      `json:"wan_count"`
	Wans         []Wan    `json:"wans"`
	PartReady    bool     `json:"part_ready"`
	Mode         string   `json:"mode"`
	DetectedMode string   `json:"detected_mode"`
	Reasons      []string `json:"reasons"`
	SecretSet    bool     `json:"secret_set"`
	Version      string   `json:"version"`
	At           int64    `json:"at"`
}

type ifaceDump struct {
	Interface []struct {
		Interface string `json:"interface"`
		Up        bool   `json:"up"`
		Proto     string `json:"proto"`
		Device    string `json:"device"`
		L3Device  string `json:"l3_device"`
		Route     []struct {
			Target  string `json:"target"`
			Mask    string `json:"mask"`
			Nexthop string `json:"nexthop"`
		} `json:"route"`
	} `json:"interface"`
}

// Wans 从 network.interface dump 动态枚举所有带默认路由的逻辑接口；
// ip rule / ip route show table 只用于补充策略路由表映射，判不出留空。
func Wans(ctx context.Context) ([]Wan, error) {
	var d ifaceDump
	if err := backend.UbusCall(ctx, "network.interface", "dump", nil, &d); err != nil {
		return nil, err
	}
	out := []Wan{}
	for _, it := range d.Interface {
		isWan := false
		for _, r := range it.Route {
			if r.Target == "0.0.0.0" && (r.Mask == "0" || r.Mask == "0.0.0.0") {
				isWan = true
				break
			}
		}
		if !isWan {
			continue
		}
		dev := it.L3Device
		if dev == "" {
			dev = it.Device
		}
		out = append(out, Wan{Name: it.Interface, Device: dev, Up: it.Up, Proto: it.Proto})
	}
	// 策略路由表 → 出口设备的映射（尽力而为，失败不影响枚举结果）。
	tables := ruleTables(ctx)
	for table, dev := range tables {
		if dev == "" {
			continue
		}
		for i := range out {
			if out[i].Device != "" && out[i].Device == dev {
				out[i].RouteTable = table
			}
		}
	}
	return out, nil
}

func ruleTables(ctx context.Context) map[string]string {
	res := map[string]string{}
	s, err := backend.Run(ctx, 3*time.Second, "ip", "rule")
	if err != nil {
		return res
	}
	for _, line := range strings.Split(s, "\n") {
		f := strings.Fields(line)
		table := ""
		for i := range f {
			if f[i] == "lookup" && i+1 < len(f) {
				table = f[i+1]
				break
			}
		}
		if table == "" || table == "local" || table == "main" || table == "default" {
			continue
		}
		if _, ok := res[table]; ok {
			continue
		}
		r, err := backend.Run(ctx, 2*time.Second, "ip", "route", "show", "table", table)
		dev := ""
		if err == nil {
			for _, rl := range strings.Split(r, "\n") {
				if !strings.HasPrefix(rl, "default ") {
					continue
				}
				rf := strings.Fields(rl)
				for i := range rf {
					if rf[i] == "dev" && i+1 < len(rf) {
						dev = rf[i+1]
						break
					}
				}
				break
			}
		}
		res[table] = dev
	}
	return res
}

// ---- 九项检测 ----

func httpProbe(ctx context.Context, c Config, secret string) (bool, string) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.APIBase()+"/configs", nil)
	if err != nil {
		return false, err.Error()
	}
	if secret != "" {
		req.Header.Set("Authorization", "Bearer "+secret)
	}
	cl := &http.Client{Timeout: c.APITimeout()}
	resp, err := cl.Do(req)
	if err != nil {
		return false, err.Error()
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return false, "HTTP " + strconv.Itoa(resp.StatusCode)
	}
	return true, ""
}

func wifiCapable(ctx context.Context) bool {
	if s, err := backend.Run(ctx, 3*time.Second, "ubus", "call", "iwinfo", "devices"); err == nil {
		var d struct {
			Devices []string `json:"devices"`
		}
		if json.Unmarshal([]byte(s), &d) == nil && len(d.Devices) > 0 {
			return true
		}
	}
	// 回退：/proc/net/wireless 列出无线设备名
	if b, err := os.ReadFile("/proc/net/wireless"); err == nil && strings.Count(string(b), "\n") > 2 {
		return true
	}
	return false
}

func conntrackCapable() bool {
	b, err := os.ReadFile("/proc/net/nf_conntrack")
	return err == nil || os.IsPermission(err) && b != nil
}

func dnsLogEnabled(ctx context.Context) bool {
	v, err := backend.UCIGet(ctx, "dhcp.@dnsmasq[0].logqueries")
	return err == nil && strings.TrimSpace(v) == "1"
}

// sniffInfo 从 OpenClash UCI 与运行配置判断 sniffer / fake-ip / store-fake-ip。
// 不读进程内存、不改配置、不调写接口。
func sniffInfo(ctx context.Context) (bool, string) {
	mode, _ := backend.UCIGet(ctx, "openclash.config.en_mode")
	store, _ := backend.UCIGet(ctx, "openclash.config.store_fakeip")
	path, _ := backend.UCIGet(ctx, "openclash.config.config_path")
	meta := []string{}
	if mode == "fake-ip" {
		meta = append(meta, "enhanced-mode=fake-ip")
	}
	if store == "1" {
		meta = append(meta, "store-fake-ip=true")
	}
	on := len(meta) > 0
	// 运行配置由 yml_change.sh 生成，落在 /etc/openclash/<basename>。
	if path != "" {
		run := filepath.Join("/etc/openclash", filepath.Base(path))
		if b, err := os.ReadFile(run); err == nil {
			if len(b) > 262144 {
				b = b[:262144]
			}
			s := string(b)
			if strings.Contains(s, "sniffer:") || strings.Contains(s, "force-dns-mapping: true") {
				on = true
				meta = append(meta, "sniffer=on")
			}
		}
	}
	return on, strings.Join(meta, " / ")
}

// Detect 执行九项只读探测、动态枚举 WAN、判定模式并逐条给出理由。
func Detect(ctx context.Context, c Config) DetectResult {
	r := DetectResult{Success: true, Checks: []Check{}, Wans: []Wan{}, Reasons: []string{}, Version: Version, At: time.Now().Unix()}
	secret := ReadSecret(ctx, c)
	r.SecretSet = secret != ""

	// oc：OpenClash 是否启用（核心探活交给 api 项）
	en, _ := backend.UCIGet(ctx, "openclash.config.enable")
	oc := strings.TrimSpace(en) == "1"
	r.Checks = append(r.Checks, Check{ID: "oc", On: oc, Source: "uci openclash.config.enable", Impact: "规则链 / chains / fake-ip 上下文"})

	// api：external-controller 只读探活
	apiOK, apiErr := httpProbe(ctx, c, secret)
	r.Checks = append(r.Checks, Check{ID: "api", On: apiOK, Source: "GET " + c.APIBase() + "/configs", Impact: "/connections 等只读 API", Meta: errorHint(apiErr)})

	// wan：动态枚举 N 个出口
	wans, werr := Wans(ctx)
	wanOK := werr == nil
	r.Wans = wans
	r.WanCount = len(wans)
	r.Checks = append(r.Checks, Check{ID: "wan", On: wanOK, Meta: r.WanCount, Source: "ubus network.interface dump + ip rule", Impact: "决定 full / multiwan，产出 wans[]"})

	// nlbw
	_, nerr := backend.Run(ctx, 3*time.Second, "ubus", "call", "nlbw", "get")
	r.Checks = append(r.Checks, Check{ID: "nlbw", On: nerr == nil, Source: "ubus nlbw get", Impact: "按设备/时间段流量统计"})

	// part
	r.PartReady = PartReady(ctx)
	r.Checks = append(r.Checks, Check{ID: "part", On: r.PartReady, Source: "uci wrtafterai.data.status", Impact: "允许 7 天日志与历史回溯"})

	// wifi
	wifi := wifiCapable(ctx)
	r.Checks = append(r.Checks, Check{ID: "wifi", On: wifi, Source: "ubus iwinfo devices / /proc/net/wireless", Impact: "区分 WiFi / 有线"})

	// ct
	ct := conntrackCapable()
	r.Checks = append(r.Checks, Check{ID: "ct", On: ct, Source: "/proc/net/nf_conntrack", Impact: "连接与源端口（简单模式关键）"})

	// dns
	dns := dnsLogEnabled(ctx)
	r.Checks = append(r.Checks, Check{ID: "dns", On: dns, Source: "uci dhcp.@dnsmasq[0].logqueries", Impact: "本地 DNS 解析过程标「实测」"})

	// sniff
	sniff, sniffMeta := sniffInfo(ctx)
	r.Checks = append(r.Checks, Check{ID: "sniff", On: sniff, Meta: sniffMeta, Source: "openclash UCI + 运行配置", Impact: "fake-ip 下域名置信度"})

	on := map[string]bool{}
	for _, ch := range r.Checks {
		on[ch.ID] = ch.On
	}
	detected := decide(c, on, r.WanCount)
	r.DetectedMode = detected
	r.Mode = c.Mode
	if c.Mode == "auto" {
		r.Mode = detected
	}
	r.Reasons = reasons(c, on, r.WanCount, r.PartReady)
	return r
}

// decide 与原型 detect() 严格一致；wan_count 是检测结果，不是枚举常量。
func decide(c Config, on map[string]bool, wanCount int) string {
	if c.Mode != "auto" {
		return c.Mode
	}
	if !on["ct"] || (!on["wifi"] && !on["nlbw"]) {
		return "minimal"
	}
	if !on["oc"] || !on["api"] || !on["wan"] || wanCount > 1 {
		return "multiwan"
	}
	return "full"
}

func reasons(c Config, on map[string]bool, wanCount int, part bool) []string {
	out := []string{}
	if c.Mode != "auto" {
		out = append(out, "用户强制指定模式（自动判定被覆盖）")
	}
	if !on["oc"] {
		out = append(out, "OpenClash 未运行 → 规则链与 fake-ip 反查不可用")
	}
	if !on["api"] {
		out = append(out, "external-controller 不可达 → /connections 数据缺失")
	}
	if !on["wan"] {
		out = append(out, "WAN 接口数量检测未启用 → 按多 WAN 保守处理")
	} else if wanCount > 1 {
		out = append(out, "检测到 "+strconv.Itoa(wanCount)+" 个 WAN 接口 → 需按出口分别统计")
	}
	if !on["ct"] {
		out = append(out, "conntrack 不可用 → 仅剩接口级计数")
	}
	if !on["nlbw"] {
		out = append(out, "nlbwmon 不可用 → 设备时间段统计降级")
	}
	if !part {
		out = append(out, "数据分区未 ready → 最长保留 24h，仅内存环形，禁止写 overlay")
	}
	if !on["dns"] {
		out = append(out, "DNS 查询日志关闭 → 解析过程标「补查」而非实测")
	}
	if !on["sniff"] {
		out = append(out, "sniffer / fake-ip 映射不可用 → 域名置信度降低")
	}
	if len(out) == 0 {
		out = append(out, "全部检测通过，使用完整链路能力")
	}
	return out
}

func errorHint(s string) string {
	if s == "" {
		return ""
	}
	// 敏感值不得出现在返回与日志里。
	if strings.Contains(s, "Bearer") || strings.Contains(s, "password") {
		return "<redacted>"
	}
	if len(s) > 120 {
		s = s[:120]
	}
	return s
}

// ---- 轻量缓存：status 每 3 秒轮询，不应每次跑九项检测 ----

var (
	detectMu    sync.Mutex
	detectCache DetectResult
	detectAt    time.Time
)

// DetectCached 供 status / flow_view 复用 30 秒内的检测结果。
func DetectCached(ctx context.Context, c Config) DetectResult {
	detectMu.Lock()
	defer detectMu.Unlock()
	if time.Since(detectAt) < 30*time.Second && len(detectCache.Checks) > 0 {
		return detectCache
	}
	r := Detect(ctx, c)
	detectCache, detectAt = r, time.Now()
	return r
}

// CollectorState 由 M3 的采集器填充；未启动时如实报 not_running。
var (
	collectorMu    sync.Mutex
	collectorState = "not_running"
	collectorNote  = ""
)

func SetCollectorState(state, note string) {
	collectorMu.Lock()
	defer collectorMu.Unlock()
	collectorState, collectorNote = state, note
}

func GetCollectorState() (string, string) {
	collectorMu.Lock()
	defer collectorMu.Unlock()
	return collectorState, collectorNote
}

// Status 是 status 方法的完整返回（不含 secret 明文）。
func Status(ctx context.Context, c Config) map[string]any {
	d := DetectCached(ctx, c)
	state, note := GetCollectorState()
	partition := "overlay_only"
	if d.PartReady {
		partition = "ready"
	}
	return map[string]any{
		"success":          true,
		"mode":             d.Mode,
		"detected_mode":    d.DetectedMode,
		"wan_count":        d.WanCount,
		"wans":             d.Wans,
		"collector":        state,
		"collector_note":   note,
		"partition":        partition,
		"keep":             c.Keep,
		"freq":             c.Freq,
		"quota":            c.QuotaMB,
		"secret_set":       d.SecretSet,
		"version":          Version,
		"degraded_reasons": d.Reasons,
		"at":               d.At,
	}
}
