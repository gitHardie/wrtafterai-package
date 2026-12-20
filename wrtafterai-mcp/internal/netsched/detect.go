package netsched

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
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
			Mask    any    `json:"mask"` // 真机是数字 0，旧代码声明为 string 会让整个 dump 解析失败
			Nexthop string `json:"nexthop"`
		} `json:"route"`
	} `json:"interface"`
}

// isDefaultRoute 兼容 ubus 里 mask 为数字 0（真机实测）或字符串 "0"/"0.0.0.0"，
// 同时接受 IPv4 0.0.0.0 与 IPv6 :: 的默认路由。
func isDefaultRoute(target string, mask any) bool {
	m := fmt.Sprint(mask)
	if m != "0" && m != "0.0.0.0" {
		return false
	}
	return target == "0.0.0.0" || target == "::"
}

// Wans 从 network.interface dump 动态枚举所有带默认路由的逻辑接口。
// wan / wan6 常共用同一 l3_device（双栈不算两个出口）：按设备去重，IPv4 优先。
// 不假设 WAN 数量、不假设接口命名；ip rule 只补充策略路由表映射。
func Wans(ctx context.Context) ([]Wan, error) {
	var d ifaceDump
	if err := backend.UbusCall(ctx, "network.interface", "dump", nil, &d); err != nil {
		return nil, err
	}
	out := []Wan{}
	idx := map[string]int{}
	v6only := map[string]bool{}
	for _, it := range d.Interface {
		def := false
		v6 := true
		for _, r := range it.Route {
			if !isDefaultRoute(r.Target, r.Mask) {
				continue
			}
			def = true
			if r.Target == "0.0.0.0" {
				v6 = false
			}
		}
		if !def {
			continue
		}
		dev := it.L3Device
		if dev == "" {
			dev = it.Device
		}
		key := dev
		if key == "" {
			key = it.Interface
		}
		w := Wan{Name: it.Interface, Device: dev, Up: it.Up, Proto: it.Proto}
		if i, ok := idx[key]; ok {
			// 同一物理出口已有条目：IPv4 覆盖 IPv6-only，其余保留先出现的。
			if v6only[key] && !v6 {
				out[i] = w
				v6only[key] = false
			}
			continue
		}
		idx[key] = len(out)
		v6only[key] = v6
		out = append(out, w)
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

// nlbwCapable 不依赖 ubus 的 nlbw 对象：真机实证 nlbwmon 已编入并运行，
// 但 ubus list 里没有 nlbw 对象，用 `ubus call nlbw get` 会误报未启用。
// 以「二进制存在 + 进程在运行」为准；这仅是增强统计能力，不决定模式。
func nlbwCapable() (bool, string) {
	if _, err := os.Stat("/usr/sbin/nlbwmon"); err != nil {
		return false, "nlbwmon 未安装"
	}
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return false, "无法读取 /proc"
	}
	for _, e := range ents {
		if !e.IsDir() {
			continue
		}
		b, err := os.ReadFile(filepath.Join("/proc", e.Name(), "comm"))
		if err == nil && strings.TrimSpace(string(b)) == "nlbwmon" {
			return true, "nlbwmon 进程运行中"
		}
	}
	return false, "nlbwmon 已安装但进程未运行"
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

	// wan：动态枚举 N 个出口；失败时把真实错误放进 meta，不再只报「检测未启用」
	wans, werr := Wans(ctx)
	wanOK := werr == nil
	r.Wans = wans
	r.WanCount = len(wans)
	wanMeta := any(r.WanCount)
	if werr != nil {
		wanMeta = errorHint(werr.Error())
	}
	r.Checks = append(r.Checks, Check{ID: "wan", On: wanOK, Meta: wanMeta, Source: "ubus network.interface dump + ip rule", Impact: "决定 full / multiwan，产出 wans[]"})

	// nlbw：增强统计，不参与模式判定
	nlbwOn, nlbwMeta := nlbwCapable()
	r.Checks = append(r.Checks, Check{ID: "nlbw", On: nlbwOn, Meta: nlbwMeta, Source: "/usr/sbin/nlbwmon + /proc/*/comm", Impact: "增强：设备时间段历史流量（本插件自带回溯统计，不依赖它）"})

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
	wanHint := ""
	if werr != nil {
		wanHint = errorHint(werr.Error())
	}
	r.Reasons = reasons(c, on, r.WanCount, r.PartReady, wanHint)
	return r
}

// 模式只由「能不能拿到连接级证据」和「出口数量」决定。
// wifi / nlbwmon 是增强能力，缺失只降级理由，绝不把 full 打成 minimal。
func decide(c Config, on map[string]bool, wanCount int) string {
	if c.Mode != "auto" {
		return c.Mode
	}
	if !on["ct"] && !on["api"] {
		return "minimal" // 既无 conntrack 也无 Clash API，才只剩接口计数
	}
	if on["oc"] && on["api"] && on["wan"] && wanCount == 1 {
		return "full"
	}
	return "multiwan"
}

var modeDesc = map[string]string{
	"full":     "单 WAN + OpenClash 全链路证据链",
	"multiwan": "N 个出口 / 无 OpenClash，规则链标「不适用」",
	"minimal":  "仅接口计数，其余标未知",
}

func reasons(c Config, on map[string]bool, wanCount int, part bool, wanHint string) []string {
	mode := decide(c, on, wanCount)
	out := []string{"判定：" + mode + " · " + modeDesc[mode] + "（以下为能力降级项，不改变模式）"}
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
		msg := "WAN 出口枚举失败 → 出口判不出，路径标未知"
		if wanHint != "" {
			msg += "（" + wanHint + "）"
		}
		out = append(out, msg)
	} else if wanCount > 1 {
		out = append(out, "检测到 "+strconv.Itoa(wanCount)+" 个 WAN 出口 → 需按出口分别统计")
	}
	if !on["ct"] {
		out = append(out, "conntrack 不可用 → 简单模式下连接证据减少")
	}
	if !on["nlbw"] {
		out = append(out, "nlbwmon 增强统计不可用 → 不影响本插件自带的连接回溯统计")
	}
	if !on["wifi"] {
		out = append(out, "无无线接口 → 接入方式按有线/未知标注（x86 常见，不影响模式）")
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

// ---- 检测结果跨进程缓存 ----
// rpcd 每次 ubus 调用都会新起一个 netsched 子进程，进程内内存缓存永不命中：
// 一次页面加载里 status / detect / flow_view 会各跑一遍九项探测（真机约 9s），
// 三进程并发抢 CPU，用户感知 10s+。改为 tmpfs 快照 + flock，只允许一次探测。

const (
	detectCacheFile = "/tmp/wrtafterai-netsched/detect.json"
	detectLockFile  = "/tmp/wrtafterai-netsched/detect.lock"
	detectTTL       = 30 * time.Second
)

type detectSnapshot struct {
	At     int64        `json:"at"`
	Result DetectResult `json:"result"`
}

func readDetectCache() (DetectResult, bool) {
	b, err := os.ReadFile(detectCacheFile)
	if err != nil {
		return DetectResult{}, false
	}
	var s detectSnapshot
	if json.Unmarshal(b, &s) != nil || s.At == 0 || len(s.Result.Checks) == 0 {
		return DetectResult{}, false
	}
	if time.Since(time.Unix(s.At, 0)) > detectTTL {
		return DetectResult{}, false
	}
	return s.Result, true
}

func writeDetectCache(r DetectResult) {
	_ = os.MkdirAll(filepath.Dir(detectCacheFile), 0700)
	b, err := json.Marshal(detectSnapshot{At: time.Now().Unix(), Result: r})
	if err != nil {
		return
	}
	tmp := detectCacheFile + ".tmp"
	if os.WriteFile(tmp, b, 0600) == nil {
		_ = os.Rename(tmp, detectCacheFile)
	}
}

// detectLock 持排他文件锁，避免多个进程同时做全量探测；锁释放时缓存已就绪。
func detectLock() func() {
	_ = os.MkdirAll(filepath.Dir(detectLockFile), 0700)
	f, err := os.OpenFile(detectLockFile, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return func() {}
	}
	_ = syscall.Flock(int(f.Fd()), syscall.LOCK_EX)
	return func() {
		_ = syscall.Flock(int(f.Fd()), syscall.LOCK_UN)
		_ = f.Close()
	}
}

// DetectCached 供 status / detect / flow_view / 诊断复用 30 秒内的检测结果。
func DetectCached(ctx context.Context, c Config) DetectResult {
	unlock := detectLock()
	defer unlock()
	if r, ok := readDetectCache(); ok {
		return r
	}
	r := Detect(ctx, c)
	writeDetectCache(r)
	return r
}

// DetectFresh 是向导「重新检测」的显式刷新路径：跳过缓存但仍写回，供其它 RPC 复用。
func DetectFresh(ctx context.Context, c Config) DetectResult {
	unlock := detectLock()
	defer unlock()
	r := Detect(ctx, c)
	writeDetectCache(r)
	return r
}

// CollectorState 由采集器填充。关键：status / flow_view / 诊断都跑在
// `netsched` 子命令进程里，与 serve 进程不是同一个进程，只存内存变量会永远显示 not_running。
// 因此落一份 tmpfs 快照，跨进程读取并做过期判定。
const collectorStateFile = "/tmp/wrtafterai-netsched/collector.json"

type collectorSnapshot struct {
	State string `json:"state"`
	Note  string `json:"note"`
	At    int64  `json:"at"`
	PID   int    `json:"pid"`
}

var (
	collectorMu    sync.Mutex
	collectorState = "not_running"
	collectorNote  = ""
)

func SetCollectorState(state, note string) {
	collectorMu.Lock()
	collectorState, collectorNote = state, note
	collectorMu.Unlock()
	b, err := json.Marshal(collectorSnapshot{
		State: state, Note: note, At: time.Now().Unix(), PID: os.Getpid(),
	})
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(collectorStateFile), 0700)
	tmp := collectorStateFile + ".tmp"
	if os.WriteFile(tmp, b, 0600) == nil {
		_ = os.Rename(tmp, collectorStateFile)
	}
}

func GetCollectorState() (string, string) {
	collectorMu.Lock()
	localState, localNote := collectorState, collectorNote
	collectorMu.Unlock()
	if localState != "not_running" {
		return localState, localNote // 本进程就是采集器
	}
	b, err := os.ReadFile(collectorStateFile)
	if err != nil {
		return "not_running", "MCP serve 进程未上报采集状态（请检查 wrtafterai-mcp 服务）"
	}
	var s collectorSnapshot
	if json.Unmarshal(b, &s) != nil || s.State == "" {
		return "not_running", "采集状态快照损坏"
	}
	age := time.Now().Unix() - s.At
	if age > 30 {
		return "stale", fmt.Sprintf("采集器状态已 %d 秒未更新（可能服务未运行或采集被阻塞）", age)
	}
	return s.State, s.Note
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
