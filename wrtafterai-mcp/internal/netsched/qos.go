// qos.go：全局带宽整形（接口级 CAKE）的 UI 链路。
// 与 tools/netqos.go 的 MCP 三件套语义一致（干跑 → 文件 token 二次确认 → 备份 → 写 sqm UCI → 重启 sqm → 失败回滚），
// 但走 netsched 子命令 + 文件 token（跨进程），供 LuCI 直接调用；不新增 MCP 工具，避免工具数连锁改动。
// 上行/下行以 Mbps 入参，内部换算为 sqm 要求的 Kbps。
package netsched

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
)

const (
	qosUCIConfig = "sqm"
	qosSection   = "wrtafterai_qos"
	qosScript    = "piece_of_cake.qos"
	qosQdisc     = "cake"
)

// 路径做成变量便于单测注入临时目录；生产值为固件默认路径。
var (
	qosNameRE     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$`)
	qosBackupName = regexp.MustCompile(`^\d{8}-\d{6}$`)
	qosInitScript = "/etc/init.d/sqm"
	qosConfigPath = "/etc/config/sqm"
	qosBackupRoot = "/etc/wrtafterai/backup"
)

// qosInput 是 preview/apply 入参（Mbps）。
type qosInput struct {
	Interface string
	UpMbps    int
	DownMbps  int
	Token     string
}

// qosRollbackInput 是 rollback 入参。
type qosRollbackInput struct {
	Backup string
	Token  string
}

func qosValidate(in qosInput) error {
	if !qosNameRE.MatchString(in.Interface) {
		return fmt.Errorf("WAN 出口名非法：只能是字母数字、连字符与下划线")
	}
	if in.UpMbps < 1 || in.UpMbps > 1000 || in.DownMbps < 1 || in.DownMbps > 1000 {
		return fmt.Errorf("总带宽必须在 1-1000 Mbps")
	}
	return nil
}

// qosWANs 返回运行时枚举出的合法 WAN 名（逻辑名 + 设备名），绝不接 LAN/管理口。
func qosWANs(ctx context.Context) ([]string, error) {
	wans, err := Wans(ctx)
	if err != nil {
		return nil, err
	}
	names := []string{}
	for _, w := range wans {
		names = append(names, w.Name)
		if w.Device != "" && w.Device != w.Name {
			names = append(names, w.Device)
		}
	}
	return names, nil
}

func qosValidWAN(ctx context.Context, name string) (bool, []string) {
	names, err := qosWANs(ctx)
	if err != nil {
		return false, []string{}
	}
	for _, n := range names {
		if n == name {
			return true, names
		}
	}
	return false, names
}

// qosDeps 检查固件是否真正具备落地能力，缺依赖时返回原因，绝不写不会生效的配置。
func qosDeps(ctx context.Context) (bool, []string) {
	reasons := []string{}
	if _, err := backend.Run(ctx, 4*time.Second, "which", "tc"); err != nil {
		reasons = append(reasons, "缺少 tc 命令，无法落地 CAKE 整形")
	}
	if _, err := os.Stat(qosInitScript); err != nil {
		reasons = append(reasons, "缺少 sqm 服务脚本（sqm-scripts 未安装）")
	}
	// cake 内核模块为软检查：部分固件由 sqm 启动时按需加载，读不到只提示。
	if _, err := backend.Run(ctx, 4*time.Second, "sh", "-c", "ls /lib/modules/*/sch_cake.ko >/dev/null 2>&1"); err != nil {
		reasons = append(reasons, "提示：未找到 sch_cake.ko，sqm 启动时可能自动加载")
	}
	return len(reasons) == 0 || (len(reasons) == 1 && strings.HasPrefix(reasons[0], "提示：")), reasons
}

// qosConflicts 检查用户自装 SQM / QoSify，避免抢占其配置。
// 本插件独占 sqm.wrtafterai_qos；其余 enabled queue 视为用户配置冲突。
func qosConflicts(ctx context.Context) []string {
	out := []string{}
	if b, err := os.ReadFile("/etc/config/qosify"); err == nil &&
		strings.Contains(string(b), "option enabled '1'") {
		out = append(out, "检测到用户自装 QoSify 且已启用，拒绝接管以减少冲突")
	}
	show, err := backend.UCIShow(ctx, "sqm")
	if err != nil {
		return out
	}
	for _, line := range strings.Split(show, "\n") {
		s := strings.TrimSpace(line)
		if !strings.HasPrefix(s, "config queue") {
			continue
		}
		// 找出非本插件的 section，若其 enabled=1 则视为冲突。
		if strings.Contains(s, qosSection) {
			continue
		}
		parts := strings.Fields(s)
		if len(parts) < 3 {
			continue
		}
		sec := strings.Trim(parts[2], "'\"")
		key := qosUCIConfig + "." + sec + ".enabled"
		if v, e := backend.UCIGet(ctx, key); e == nil && v == "1" {
			out = append(out, "检测到用户自装 SQM 配置（"+sec+"）已启用，拒绝接管")
		}
	}
	return out
}

func qosPlan(name string, up, down int, supported bool, reasons []string) map[string]any {
	return map[string]any{
		"interface": name, "up_mbps": up, "down_mbps": down,
		"qdisc": qosQdisc, "script": qosScript,
		"upload_kbps": up * 1000, "download_kbps": down * 1000,
		"uci_section": qosUCIConfig + "." + qosSection,
		"supported":   supported, "reasons": reasons,
		"scope":     "仅 WAN 出口 " + name + "；LAN / SSH / LuCI / Tailscale / MCP 管理通道不受影响",
		"protected": []string{"br-lan", "lo", "SSH", "LuCI", "Tailscale", "MCP 8443"},
	}
}

func qosPreview(ctx context.Context, in qosInput) map[string]any {
	if err := qosValidate(in); err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	ok, names := qosValidWAN(ctx, in.Interface)
	if !ok {
		return map[string]any{"success": false, "error": "出口不是运行时枚举出的 WAN；可用出口：" + strings.Join(names, ", ")}
	}
	depOK, reasons := qosDeps(ctx)
	conflicts := qosConflicts(ctx)
	all := append(append([]string{}, reasons...), conflicts...)
	supported := depOK && len(conflicts) == 0
	return map[string]any{
		"success": true, "need_confirm": true,
		"plan":      qosPlan(in.Interface, in.UpMbps, in.DownMbps, supported, all),
		"note":      "干跑完成，未写入任何配置；确认后携带 confirm_token 再提交",
		"available": names,
	}
}

// qosStatus 读 sqm 当前整形状态（只读），供 UI 回显是否已应用。
func qosStatus(ctx context.Context) map[string]any {
	enabled, _ := backend.UCIGet(ctx, qosUCIConfig+"."+qosSection+".enabled")
	iface, _ := backend.UCIGet(ctx, qosUCIConfig+"."+qosSection+".interface")
	up, _ := backend.UCIGet(ctx, qosUCIConfig+"."+qosSection+".upload")
	down, _ := backend.UCIGet(ctx, qosUCIConfig+"."+qosSection+".download")
	qdisc, _ := backend.UCIGet(ctx, qosUCIConfig+"."+qosSection+".qdisc")
	upMbps, _ := strconv.Atoi(up)
	downMbps, _ := strconv.Atoi(down)
	if upMbps > 0 {
		upMbps /= 1000
	}
	if downMbps > 0 {
		downMbps /= 1000
	}
	names, _ := qosWANs(ctx)
	source := "none"
	if iface != "" {
		if ok, _ := qosValidWAN(ctx, iface); ok {
			source = "wrtafterai"
		} else {
			source = "user"
		}
	}
	return map[string]any{
		"success": true, "on": enabled == "1", "interface": iface,
		"up_mbps": upMbps, "down_mbps": downMbps, "qdisc": qdisc,
		"source": source, "available": names, "version": Version,
	}
}

func qosApplySign(in qosInput) map[string]string {
	return map[string]string{
		"iface": strings.TrimSpace(in.Interface),
		"up":    strconv.Itoa(in.UpMbps),
		"down":  strconv.Itoa(in.DownMbps),
		"qdisc": qosQdisc,
	}
}

// qosApply 两阶段写：token 空发令牌；带 token 则备份 sqm → 写 UCI → 重启 sqm → 失败回滚。
func qosApply(ctx context.Context, in qosInput) map[string]any {
	if err := qosValidate(in); err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	sign := qosApplySign(in)
	if in.Token == "" {
		p := qosPreview(ctx, in)
		if p["success"] != true {
			return p
		}
		plan, _ := p["plan"].(map[string]any)
		if plan != nil && plan["supported"] == false {
			return map[string]any{"success": false, "error": "当前环境不支持全局整形", "plan": plan}
		}
		t, err := issueToken("qos_apply", sign)
		if err != nil {
			return map[string]any{"success": false, "error": err.Error()}
		}
		p["confirm_token"] = t
		p["note"] = "请确认后携带 confirm_token 再提交；令牌 5 分钟内有效"
		return p
	}
	if err := consumeToken("qos_apply", in.Token, sign); err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	// 执行前复查。
	ok, names := qosValidWAN(ctx, in.Interface)
	if !ok {
		return map[string]any{"success": false, "error": "出口不是 WAN；可用出口：" + strings.Join(names, ", ")}
	}
	depOK, reasons := qosDeps(ctx)
	if !depOK {
		return map[string]any{"success": false, "error": strings.Join(reasons, "；")}
	}
	if c := qosConflicts(ctx); len(c) > 0 {
		return map[string]any{"success": false, "error": strings.Join(c, "；")}
	}
	backup, err := backupQoS()
	if err != nil {
		return map[string]any{"success": false, "error": "sqm 配置备份失败: " + err.Error()}
	}
	changes, err := applyQoSUCI(ctx, in)
	if err != nil {
		if backup != "" {
			_ = restoreQoSBackup(backup)
		}
		return map[string]any{"success": false, "error": err.Error(), "changes": changes}
	}
	if _, err := backend.Run(ctx, 20*time.Second, qosInitScript, "restart"); err != nil {
		if backup != "" {
			_ = restoreQoSBackup(backup)
			_, _ = backend.Run(ctx, 20*time.Second, qosInitScript, "restart")
		}
		return map[string]any{"success": false, "error": "sqm 重启失败，已回滚: " + err.Error(), "changes": changes}
	}
	return map[string]any{
		"success": true, "applied": true, "backup": backup, "changes": changes,
		"status": qosStatus(ctx), "message": "全局带宽整形已应用",
	}
}

func applyQoSUCI(ctx context.Context, in qosInput) ([]string, error) {
	_, _ = backend.Run(ctx, 10*time.Second, "uci", "-q", "delete", qosUCIConfig+"."+qosSection)
	out, err := backend.Run(ctx, 10*time.Second, "uci", "add", qosUCIConfig, "queue")
	if err != nil {
		return nil, err
	}
	sec := strings.TrimSpace(out)
	if !qosNameRE.MatchString(sec) {
		return nil, fmt.Errorf("uci add 返回的 section 名非法: %s", sec)
	}
	if _, err := backend.Run(ctx, 10*time.Second, "uci", "rename", qosUCIConfig+"."+sec+"="+qosSection); err != nil {
		return nil, err
	}
	values := []struct{ key, val string }{
		{"enabled", "1"},
		{"interface", strings.TrimSpace(in.Interface)},
		{"download", strconv.Itoa(in.DownMbps * 1000)},
		{"upload", strconv.Itoa(in.UpMbps * 1000)},
		{"qdisc", qosQdisc},
		{"script", qosScript},
		{"qdisc_advanced", "0"},
		{"linklayer", "ethernet"},
		{"overhead", "44"},
	}
	changes := []string{}
	for _, kv := range values {
		if _, err := backend.Run(ctx, 10*time.Second, "uci", "set", qosUCIConfig+"."+qosSection+"."+kv.key+"="+kv.val); err != nil {
			return changes, err
		}
		changes = append(changes, qosUCIConfig+"."+qosSection+"."+kv.key+"="+kv.val)
	}
	if _, err := backend.Run(ctx, 10*time.Second, "uci", "commit", qosUCIConfig); err != nil {
		return changes, err
	}
	got, err := backend.UCIGet(ctx, qosUCIConfig+"."+qosSection+".interface")
	if err != nil || got != strings.TrimSpace(in.Interface) {
		return changes, fmt.Errorf("写后验证失败：interface 回读不一致")
	}
	return changes, nil
}

func backupQoS() (string, error) {
	b, err := os.ReadFile(qosConfigPath)
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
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
	if !qosBackupName.MatchString(name) {
		return fmt.Errorf("备份名格式非法")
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
		if !e.IsDir() || !qosBackupName.MatchString(e.Name()) {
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

func qosRollbackSign(name string) map[string]string {
	return map[string]string{"backup": name}
}

// qosRollback 两阶段回滚：删除本插件独占的 wrtafterai_qos section，commit 后重启 sqm。
// 不整体恢复备份——备份只用于 apply 失败时的完整还原；用户自装的其他 sqm section 一律不碰。
// 签名固定为 rollback，因此首次 apply 前无备份仍可回滚（删除一个不存在的 section 是幂等的）。
func qosRollback(ctx context.Context, in qosRollbackInput) map[string]any {
	sign := qosRollbackSign("rollback")
	if in.Token == "" {
		t, err := issueToken("qos_rollback", sign)
		if err != nil {
			return map[string]any{"success": false, "error": err.Error()}
		}
		return map[string]any{
			"success": true, "need_confirm": true, "confirm_token": t,
			"preview": sign, "note": "确认后携带 confirm_token 移除本插件的全局整形 section",
		}
	}
	if err := consumeToken("qos_rollback", in.Token, sign); err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	// 幂等删除本插件 section，不影响用户自己的 sqm queue。
	_, _ = backend.Run(ctx, 10*time.Second, "uci", "-q", "delete", qosUCIConfig+"."+qosSection)
	if _, err := backend.Run(ctx, 10*time.Second, "uci", "commit", qosUCIConfig); err != nil {
		return map[string]any{"success": false, "error": "sqm 配置提交失败: " + err.Error()}
	}
	if _, err := backend.Run(ctx, 20*time.Second, qosInitScript, "restart"); err != nil {
		return map[string]any{"success": false, "error": "sqm 重启失败: " + err.Error()}
	}
	return map[string]any{"success": true, "rolled_back": true, "status": qosStatus(ctx)}
}
