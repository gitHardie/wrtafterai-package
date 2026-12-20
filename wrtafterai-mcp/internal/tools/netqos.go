// netqos.go：V0.2 受控写——QoS 带宽调控三件套（preview / apply / rollback）。
// 全部经 Guard（write token + 干跑 + change_id 二次确认 + 备份 + 审计），不建第二套确认链路。
// 策略用一个 sqm UCI queue section 表达（不做 CRUD 全家桶）；接口只允许运行时枚举出的
// WAN 逻辑接口，绝不接 LAN/管理通道；依赖缺失或用户自装 SQM/QoSify 时拒绝接管并给出原因。
package tools

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
	"github.com/gitHardie/wrtafterai-mcp/internal/netsched"
	"github.com/gitHardie/wrtafterai-mcp/internal/policy"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	qosUCIConfig  = "sqm"               // OpenWrt SQM 标准配置包
	qosSection    = "wrtafterai_qos"    // 本插件独占的 queue section，避免与用户配置同名
	qosScript     = "piece_of_cake.qos" // CAKE 单队列脚本，天然按流公平，不需逐设备规则
	qosInitScript = "/etc/init.d/sqm"
)

var qosBackupNameRE = regexp.MustCompile(`^\d{8}-\d{6}$`)

// 备份路径与配置文件路径做成包变量，便于单测注入临时目录；生产值为下面的默认值。
var (
	qosBackupRoot = "/etc/wrtafterai/backup" // 与现有 backupConfig 共用备份根
	qosConfigPath = filepath.Join("/etc/config", qosUCIConfig)
)

// qosPolicy 是最小策略表达：接口级 CAKE 整形。CAKE 的公平队列自动抑制单设备抢占，
// 因此不引入逐设备规则（那是 qosify 的能力，当前固件未内置）。
type qosPolicy struct {
	Interface    string
	UploadKbps   int
	DownloadKbps int
	Qdisc        string
}

func (p qosPolicy) validate() error {
	if !hostnameRE.MatchString(p.Interface) {
		return &simpleError{"interface 只能是字母数字和连字符"}
	}
	if p.UploadKbps < 100 || p.UploadKbps > 1000000 {
		return &simpleError{"upload_kbps 必须在 100-1000000"}
	}
	if p.DownloadKbps < 100 || p.DownloadKbps > 1000000 {
		return &simpleError{"download_kbps 必须在 100-1000000"}
	}
	if p.Qdisc != "cake" && p.Qdisc != "fq_codel" {
		return &simpleError{"qdisc 只能是 cake 或 fq_codel"}
	}
	return nil
}

type qosPolicyInput struct {
	ConfirmInput
	Interface    string `json:"interface"`
	UploadKbps   int    `json:"upload_kbps"`
	DownloadKbps int    `json:"download_kbps"`
	Qdisc        string `json:"qdisc,omitempty"`
}

type qosRollbackInput struct {
	ConfirmInput
	Backup string `json:"backup,omitempty"`
}

type qosPayload struct {
	Action       string `json:"action"`
	Interface    string `json:"interface,omitempty"`
	UploadKbps   int    `json:"upload_kbps,omitempty"`
	DownloadKbps int    `json:"download_kbps,omitempty"`
	Qdisc        string `json:"qdisc,omitempty"`
	Backup       string `json:"backup,omitempty"`
}

type qosOutput struct {
	Preview   *PreviewResult `json:"preview,omitempty"`
	Supported *bool          `json:"supported,omitempty"`
	Reasons   []string       `json:"reasons,omitempty"`
	Plan      map[string]any `json:"plan,omitempty"`
	Changes   []string       `json:"changes,omitempty"`
	Backup    string         `json:"backup,omitempty"`
	Message   string         `json:"message,omitempty"`
}

// ---- 依赖与冲突检查（preview 干跑的核心，也是 apply 执行前的复查）----

type qosDeps struct {
	Supported bool
	Checks    map[string]bool
	Reasons   []string
}

// checkQoSDeps 检查固件是否具备真正落地 QoS 的依赖。缺 tc 或 sqm-scripts 时
// supported=false 并给出原因，绝不写一个不会生效的配置骗用户。cake/ifb 为软检查：
// sqm 启动时通常会自动加载，读不到只提示，不阻止。
func checkQoSDeps(ctx context.Context) qosDeps {
	r := qosDeps{Supported: true, Checks: map[string]bool{}, Reasons: []string{}}
	probe := func(id, name string, args ...string) string {
		out, err := backend.Run(ctx, 4*time.Second, name, args...)
		if err != nil {
			r.Checks[id] = false
			return ""
		}
		r.Checks[id] = true
		return out
	}
	if probe("tc", "which", "tc") == "" {
		r.Supported = false
		r.Reasons = append(r.Reasons, "缺少 tc 命令（需 ip-full/iproute2），当前固件无法落地 QoS")
	}
	if probe("sqm-scripts", "ls", qosInitScript) == "" {
		r.Supported = false
		r.Reasons = append(r.Reasons, "缺少 sqm-scripts（/etc/init.d/sqm），需补入固件并重新编译")
	}
	mods := probe("cake-module", "cat", "/proc/modules")
	if mods == "" || !strings.Contains(strings.ToLower(mods), "cake") {
		r.Reasons = append(r.Reasons, "未确认 cake qdisc 已加载；sqm 启动时通常会自动加载")
	}
	ifb := probe("ifb", "cat", "/proc/net/dev")
	if ifb == "" || !strings.Contains(ifb, "ifb") {
		r.Reasons = append(r.Reasons, "未发现 ifb 虚拟接口；sqm 通常会自动创建")
	}
	return r
}

// uciEnabledSections 解析 `uci show` 输出，返回 enabled=1 的 section 名集合。
func uciEnabledSections(out, pkg string) []string {
	enabled := map[string]bool{}
	prefix := pkg + "."
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		if !strings.HasPrefix(line, prefix) {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok || strings.Trim(v, "'\"") != "1" {
			continue
		}
		parts := strings.Split(strings.TrimPrefix(k, prefix), ".")
		if len(parts) >= 2 && parts[len(parts)-1] == "enabled" {
			enabled[parts[0]] = true
		}
	}
	res := make([]string, 0, len(enabled))
	for s := range enabled {
		res = append(res, s)
	}
	sort.Strings(res)
	return res
}

// checkQoSConflicts 遵循「同一接口同一方向只能有一个队列管理者」：
// 检测到用户自装且启用的 SQM queue 或 qosify 时拒绝接管，不静默覆盖。
func checkQoSConflicts(ctx context.Context) []string {
	out := []string{}
	sqm, _ := backend.UCIShow(ctx, qosUCIConfig)
	for _, sec := range uciEnabledSections(sqm, qosUCIConfig) {
		if sec != qosSection {
			out = append(out, "检测到已启用的 SQM queue（"+sec+"）：同一出口只能有一个队列管理者，拒绝接管；请先停用现有 SQM")
		}
	}
	qosify, _ := backend.UCIShow(ctx, "qosify")
	if strings.TrimSpace(qosify) != "" {
		out = append(out, "检测到 qosify 配置，拒绝接管队列管理以避免双管理者冲突")
	}
	return out
}

// qosValidInterface 只允许运行时枚举出的 WAN 逻辑接口（或物理设备名），
// 从根上杜绝把策略挂到 br-lan / lo 等管理入口导致远程失联。
func qosValidInterface(ctx context.Context, name string) (bool, []string) {
	wans, err := netsched.Wans(ctx)
	names := []string{}
	if err != nil {
		return false, names
	}
	for _, w := range wans {
		names = append(names, w.Name)
		if w.Device != "" && w.Device != w.Name {
			names = append(names, w.Device)
		}
	}
	for _, n := range names {
		if n == name {
			return true, names
		}
	}
	return false, names
}

func qosPlan(p qosPolicy, deps qosDeps, conflicts []string) map[string]any {
	reasons := append(append([]string{}, deps.Reasons...), conflicts...)
	return map[string]any{
		"interface": p.Interface, "upload_kbps": p.UploadKbps,
		"download_kbps": p.DownloadKbps, "qdisc": p.Qdisc, "script": qosScript,
		"uci_section": qosUCIConfig + "." + qosSection,
		"supported":   deps.Supported && len(conflicts) == 0,
		"reasons":     reasons,
		"scope":       "仅 WAN 出口 " + p.Interface + "；LAN / SSH / LuCI / Tailscale / MCP 管理通道不受影响",
		"protected":   []string{"br-lan", "lo", "SSH", "LuCI", "Tailscale", "MCP 8443"},
	}
}

func qosPolicyFromInput(in qosPolicyInput) qosPolicy {
	q := in.Qdisc
	if q == "" {
		q = "cake"
	}
	return qosPolicy{Interface: in.Interface, UploadKbps: in.UploadKbps, DownloadKbps: in.DownloadKbps, Qdisc: q}
}

func qosSummary(p qosPolicy) string {
	return fmt.Sprintf("QoS 整形：%s 上行 %s Kbps / 下行 %s Kbps（%s）",
		p.Interface, strconv.Itoa(p.UploadKbps), strconv.Itoa(p.DownloadKbps), p.Qdisc)
}

// ---- router.net_qos_preview：纯只读干跑，不写盘、不产生 change_id ----

func qosPreviewHandler(ctx context.Context, req *mcp.CallToolRequest, in qosPolicyInput) (*mcp.CallToolResult, qosOutput, error) {
	p := qosPolicyFromInput(in)
	if err := p.validate(); err != nil {
		return nil, qosOutput{}, err
	}
	ok, names := qosValidInterface(ctx, p.Interface)
	if !ok {
		return nil, qosOutput{Supported: boolPtr(false), Reasons: []string{
			"接口 " + p.Interface + " 不是运行时枚举出的 WAN 出口；可用出口：" + strings.Join(names, ", "),
		}}, nil
	}
	deps := checkQoSDeps(ctx)
	conflicts := checkQoSConflicts(ctx)
	supported := deps.Supported && len(conflicts) == 0
	return nil, qosOutput{
		Supported: boolPtr(supported),
		Reasons:   append(append([]string{}, deps.Reasons...), conflicts...),
		Plan:      qosPlan(p, deps, conflicts),
		Message:   "干跑完成，未写入任何配置；确认后调用 router.net_qos_apply",
	}, nil
}

// ---- router.net_qos_apply：两段式写，执行前复查依赖/冲突 ----

func qosApplyHandler(ctx context.Context, req *mcp.CallToolRequest, in qosPolicyInput) (*mcp.CallToolResult, qosOutput, error) {
	p := qosPolicyFromInput(in)
	if err := p.validate(); err != nil {
		return nil, qosOutput{}, err
	}
	ok, names := qosValidInterface(ctx, p.Interface)
	if !ok {
		return nil, qosOutput{}, &simpleError{"接口不是 WAN 出口；可用出口：" + strings.Join(names, ", ")}
	}
	deps := checkQoSDeps(ctx)
	conflicts := checkQoSConflicts(ctx)
	if !deps.Supported || len(conflicts) > 0 {
		reasons := append(append([]string{}, deps.Reasons...), conflicts...)
		return nil, qosOutput{Supported: boolPtr(false), Reasons: reasons, Plan: qosPlan(p, deps, conflicts)}, nil
	}
	payload := qosPayload{Action: "apply", Interface: p.Interface, UploadKbps: p.UploadKbps,
		DownloadKbps: p.DownloadKbps, Qdisc: p.Qdisc}
	_, execute, preview, err := resolveConfirm(ctx, "router.net_qos_apply", in.ConfirmInput, payload, qosSummary(p))
	if err != nil {
		return nil, qosOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, qosOutput{Preview: &preview, Supported: boolPtr(true), Plan: qosPlan(p, deps, conflicts)}, nil
	}
	// 执行前再次复查，防止预览与确认之间状态变化。
	if d2 := checkQoSDeps(ctx); !d2.Supported {
		return nil, qosOutput{Supported: boolPtr(false), Reasons: d2.Reasons}, nil
	}
	if c2 := checkQoSConflicts(ctx); len(c2) > 0 {
		return nil, qosOutput{Supported: boolPtr(false), Reasons: c2}, nil
	}
	backup, err := backupQoSConfig()
	if err != nil {
		return nil, qosOutput{}, &simpleError{"QoS 配置备份失败: " + briefErr(err)}
	}
	changes, err := applyQoSUCI(ctx, qosPolicy{Interface: payload.Interface, UploadKbps: payload.UploadKbps,
		DownloadKbps: payload.DownloadKbps, Qdisc: payload.Qdisc})
	if err != nil {
		if backup != "" {
			restoreQoSBackup(backup)
		}
		return nil, qosOutput{Changes: changes}, &simpleError{briefErr(err)}
	}
	if _, err := backend.Run(ctx, 20*time.Second, qosInitScript, "restart"); err != nil {
		if backup != "" {
			restoreQoSBackup(backup)
			_, _ = backend.Run(ctx, 20*time.Second, qosInitScript, "restart")
		}
		return nil, qosOutput{Changes: changes}, &simpleError{"sqm 重启失败，已回滚: " + briefErr(err)}
	}
	return nil, qosOutput{Changes: changes, Backup: backup, Message: "QoS 策略已应用；建议对比优化前后指标"}, nil
}

// applyQoSUCI 写单个 sqm queue section（先删同名 section 保证幂等），提交后回读验证。
func applyQoSUCI(ctx context.Context, p qosPolicy) ([]string, error) {
	_, _ = uciRun(ctx, "-q", "delete", qosUCIConfig+"."+qosSection)
	out, err := uciRun(ctx, "add", qosUCIConfig, "queue")
	if err != nil {
		return nil, err
	}
	sec := strings.TrimSpace(out)
	if sec == "" || !sectionRE.MatchString(sec) {
		return nil, &simpleError{"uci add 返回的 section 名非法: " + sec}
	}
	if _, err := uciRun(ctx, "rename", qosUCIConfig+"."+sec+"="+qosSection); err != nil {
		return nil, err
	}
	values := []struct{ key, val string }{
		{"enabled", "1"},
		{"interface", p.Interface},
		{"download", strconv.Itoa(p.DownloadKbps)},
		{"upload", strconv.Itoa(p.UploadKbps)},
		{"qdisc", p.Qdisc},
		{"script", qosScript},
		{"qdisc_advanced", "0"},
		{"linklayer", "ethernet"},
		{"overhead", "44"},
	}
	changes := []string{}
	for _, kv := range values {
		if err := uciSet(ctx, qosUCIConfig+"."+qosSection+"."+kv.key, kv.val); err != nil {
			return changes, err
		}
		changes = append(changes, qosUCIConfig+"."+qosSection+"."+kv.key+"="+kv.val)
	}
	if err := uciCommit(ctx, qosUCIConfig); err != nil {
		return changes, err
	}
	got, err := backend.UCIGet(ctx, qosUCIConfig+"."+qosSection+".interface")
	if err != nil || got != p.Interface {
		return changes, &simpleError{"写后验证失败：interface 回读不一致"}
	}
	return changes, nil
}

// ---- router.net_qos_rollback：从时间戳备份恢复并重启 sqm ----

func backupQoSConfig() (string, error) {
	b, err := os.ReadFile(qosConfigPath)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil // 无 sqm 配置可备份，apply 前的状态即「无配置」
		}
		return "", err
	}
	name := time.Now().Format("20060102-150405")
	dir := filepath.Join(qosBackupRoot, name)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(dir, qosUCIConfig), b, 0o600); err != nil {
		return "", err
	}
	return name, nil
}

func restoreQoSBackup(name string) error {
	if !qosBackupNameRE.MatchString(name) {
		return &simpleError{"备份名格式非法"}
	}
	b, err := os.ReadFile(filepath.Join(qosBackupRoot, name, qosUCIConfig))
	if err != nil {
		return err
	}
	return os.WriteFile(qosConfigPath, b, 0o644)
}

func latestQoSBackup() string {
	entries, err := os.ReadDir(qosBackupRoot)
	if err != nil {
		return ""
	}
	names := []string{}
	for _, e := range entries {
		if !e.IsDir() || !qosBackupNameRE.MatchString(e.Name()) {
			continue
		}
		if _, err := os.Stat(filepath.Join(qosBackupRoot, e.Name(), qosUCIConfig)); err == nil {
			names = append(names, e.Name())
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(names)))
	if len(names) == 0 {
		return ""
	}
	return names[0]
}

func qosRollbackHandler(ctx context.Context, req *mcp.CallToolRequest, in qosRollbackInput) (*mcp.CallToolResult, qosOutput, error) {
	name := strings.TrimSpace(in.Backup)
	if name == "" {
		name = latestQoSBackup()
	}
	if name == "" {
		return nil, qosOutput{}, &simpleError{"没有可用的 QoS 配置备份"}
	}
	if !qosBackupNameRE.MatchString(name) {
		return nil, qosOutput{}, &simpleError{"备份名格式非法"}
	}
	if _, err := os.Stat(filepath.Join(qosBackupRoot, name, qosUCIConfig)); err != nil {
		return nil, qosOutput{}, &simpleError{"备份不存在: " + name}
	}
	payload := qosPayload{Action: "rollback", Backup: name}
	_, execute, preview, err := resolveConfirm(ctx, "router.net_qos_rollback", in.ConfirmInput, payload,
		"从备份 "+name+" 恢复 QoS 配置并重启 sqm")
	if err != nil {
		return nil, qosOutput{}, &simpleError{err.Error()}
	}
	if !execute {
		return nil, qosOutput{Preview: &preview}, nil
	}
	if err := restoreQoSBackup(payload.Backup); err != nil {
		return nil, qosOutput{}, &simpleError{"恢复备份失败: " + briefErr(err)}
	}
	if _, err := backend.Run(ctx, 20*time.Second, qosInitScript, "restart"); err != nil {
		return nil, qosOutput{}, &simpleError{"sqm 重启失败: " + briefErr(err)}
	}
	return nil, qosOutput{Backup: payload.Backup, Message: "QoS 配置已从备份恢复"}, nil
}

func boolPtr(b bool) *bool { return &b }

// RegisterNetQoS 注册三件套；全部为 write 级受控工具，走同一套 Guard/审计。
func RegisterNetQoS(s *mcp.Server, g *Guard) {
	type registration struct {
		spec Spec
		tool *mcp.Tool
	}
	regs := []registration{
		{Spec{"router.net_qos_preview", policy.LevelWrite, RiskSafe}, &mcp.Tool{
			Name: "router.net_qos_preview", Description: "Dry-run QoS policy: check firmware dependencies (tc/sqm/cake), detect conflicting SQM/QoSify, verify interface is a live WAN egress, and return impact scope. Read-only; writes nothing."}},
		{Spec{"router.net_qos_apply", policy.LevelWrite, RiskModerate}, &mcp.Tool{
			Name: "router.net_qos_apply", Description: "Apply a single CAKE shaping policy to a WAN egress. Requires write token and a dry-run change_id with confirm=true. Backs up sqm config first, restarts sqm, auto-rolls back on failure."}},
		{Spec{"router.net_qos_rollback", policy.LevelWrite, RiskDanger}, &mcp.Tool{
			Name: "router.net_qos_rollback", Description: "Restore sqm config from a timestamped backup and restart sqm. Requires write token and confirm=true."}},
	}
	AddGuardedTool(g, s, regs[0].spec, regs[0].tool, qosPreviewHandler)
	AddGuardedTool(g, s, regs[1].spec, regs[1].tool, qosApplyHandler)
	AddGuardedTool(g, s, regs[2].spec, regs[2].tool, qosRollbackHandler)
}
