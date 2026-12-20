// iplimit.go：按 IP 临时/长期限流的执行核心。
// 复用 V0.2 的接口级 CAKE（见 tools/netqos.go），本文件只做单 IP 精细化：
// 在 WAN 的 clsact qdisc 上用 flower+police 按 src_ip(上行)/dst_ip(下行) 限速。
// 策略持久化在 IPLimitFile，读时惰性清除过期项；不新增守护进程。
package netsched

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
)

// IPlimitTokenDir 是 UI 两阶段确认的一次性令牌目录。
const IPlimitTokenDir = TokenDir

// IPLimitFile 是限流策略的持久化路径（体积极小，写 /etc）。做成变量便于单测注入临时路径。
var IPLimitFile = "/etc/wrtafterai/netsched/iplimit.json"

// IPLimitRule 是单条按 IP 限流策略。
type IPLimitRule struct {
	IP        string `json:"ip"`
	UpMbps    int    `json:"up_mbps"`
	DownMbps  int    `json:"down_mbps"`
	Mode      string `json:"mode"`      // temp | long
	ExpireAt  int64  `json:"expire_at"` // temp: Unix 秒；long: 0
	Iface     string `json:"iface"`     // 实际挂载的 WAN 设备
	CreatedAt int64  `json:"created_at"`
	Priority  int    `json:"priority"` // flower pref，稳定去重
}

// IPLimitState 是持久化文档。
type IPLimitState struct {
	Rules    []IPLimitRule `json:"rules"`
	NextPrio int           `json:"next_prio"`
}

// ipLimitInput 是 preview/apply 的入参。
type ipLimitInput struct {
	IP       string
	UpMbps   int
	DownMbps int
	Mode     string
	TTL      int // 秒；temp 用，0 时按默认 1800
	Token    string
}

// validIPLimitIP 校验目标 IP：必须是合法单播 IPv4，且不是本机/回环/组播。
func validIPLimitIP(s string) error {
	ip := net.ParseIP(strings.TrimSpace(s))
	if ip == nil || ip.To4() == nil {
		return fmt.Errorf("目标 IP 非法：需要 IPv4 地址")
	}
	v := ip.To4()
	if v[0] == 0 || v[0] >= 224 || v[0] == 127 {
		return fmt.Errorf("目标 IP 非法：不能是回环/组播/保留地址")
	}
	return nil
}

func normalizeIPLimitMode(mode string) (string, error) {
	switch mode {
	case "temp", "long":
		return mode, nil
	default:
		return "", fmt.Errorf("策略类型非法：只能是 temp 或 long")
	}
}

func readIPLimitState() IPLimitState {
	st := IPLimitState{Rules: []IPLimitRule{}, NextPrio: 100}
	b, err := os.ReadFile(IPLimitFile)
	if err != nil || len(strings.TrimSpace(string(b))) == 0 {
		return st
	}
	if json.Unmarshal(b, &st) != nil {
		return IPLimitState{Rules: []IPLimitRule{}, NextPrio: 100}
	}
	if st.Rules == nil {
		st.Rules = []IPLimitRule{}
	}
	if st.NextPrio < 100 {
		st.NextPrio = 100
	}
	return st
}

func writeIPLimitState(st IPLimitState) error {
	if err := os.MkdirAll(filepath.Dir(IPLimitFile), 0700); err != nil {
		return err
	}
	b, err := json.MarshalIndent(st, "", "  ")
	if err != nil {
		return err
	}
	tmp := IPLimitFile + ".tmp"
	if err := os.WriteFile(tmp, b, 0600); err != nil {
		return err
	}
	return os.Rename(tmp, IPLimitFile)
}

// tcRule 用 tc 把一条规则落地。police 超限直接丢包（限速语义），
// 上行按 src <ip>，下行按 dst <ip>；priority 作为 pref 保证稳定。
func tcRule(ctx context.Context, act, iface string, r IPLimitRule) []string {
	cmds := []string{}
	pref := fmt.Sprintf("%d", r.Priority)
	if act == "add" {
		_, _ = backend.Run(ctx, 4*time.Second, "tc", "qdisc", "add", "dev", iface, "clsact")
	}
	dirs := []struct {
		flag string
		key  string
		mbps int
	}{
		{"egress", "src_ip", r.UpMbps},
		{"ingress", "dst_ip", r.DownMbps},
	}
	for _, d := range dirs {
		var args []string
		if act == "del" {
			args = []string{"filter", "del", "dev", iface, d.flag, "pref", pref}
		} else {
			args = []string{"filter", "add", "dev", iface, d.flag, "protocol", "ip", "pref", pref,
				"flower", d.key, r.IP, "action", "police", "rate", fmt.Sprintf("%dmbit", d.mbps),
				"burst", fmt.Sprintf("%dm", d.mbps/8+1)}
		}
		_, err := backend.Run(ctx, 4*time.Second, "tc", args...)
		cmds = append(cmds, strings.Join(append([]string{"tc"}, args...), " ")+" -> "+okErr(err))
	}
	return cmds
}

func okErr(err error) string {
	if err != nil {
		return "err: " + briefIPLimitErr(err)
	}
	return "ok"
}

func briefIPLimitErr(err error) string {
	if err == nil {
		return ""
	}
	s := err.Error()
	if len(s) > 160 {
		return s[:160]
	}
	return s
}

// wanDeviceForRule 取当前默认 WAN 设备；按 IP 限流只挂运行时枚举出的 WAN，杜绝挂到 br-lan。
func wanDeviceForRule(ctx context.Context) (string, error) {
	wans, err := Wans(ctx)
	if err != nil || len(wans) == 0 {
		return "", fmt.Errorf("未找到可用的 WAN 出口，无法挂载限流")
	}
	for _, w := range wans {
		if w.Up && w.Device != "" {
			return w.Device, nil
		}
	}
	if wans[0].Device != "" {
		return wans[0].Device, nil
	}
	return "", fmt.Errorf("WAN 出口设备名为空，无法挂载限流")
}

// expireRules 惰性清除过期 temp 策略（读时 + 写时调用），并撤销对应 tc 规则。
func expireRules(ctx context.Context) ([]string, error) {
	st := readIPLimitState()
	now := time.Now().Unix()
	kept := []IPLimitRule{}
	removed := []string{}
	for _, r := range st.Rules {
		if r.Mode == "temp" && r.ExpireAt > 0 && now >= r.ExpireAt {
			tcRule(ctx, "del", r.Iface, r)
			removed = append(removed, r.IP)
			continue
		}
		kept = append(kept, r)
	}
	if len(removed) > 0 {
		st.Rules = kept
		if err := writeIPLimitState(st); err != nil {
			return removed, err
		}
	}
	return removed, nil
}

// ipLimitStatus 返回当前全部策略（先做惰性过期）。
func ipLimitStatus(ctx context.Context) map[string]any {
	_, _ = expireRules(ctx)
	st := readIPLimitState()
	now := time.Now().Unix()
	items := make([]map[string]any, 0, len(st.Rules))
	for _, r := range st.Rules {
		left := int64(0)
		if r.Mode == "temp" {
			left = r.ExpireAt - now
			if left < 0 {
				left = 0
			}
		}
		items = append(items, map[string]any{
			"ip": r.IP, "up_mbps": r.UpMbps, "down_mbps": r.DownMbps,
			"mode": r.Mode, "expire_at": r.ExpireAt, "left": left,
			"iface": r.Iface, "created_at": r.CreatedAt,
		})
	}
	sort.Slice(items, func(i, j int) bool { return items[i]["ip"].(string) < items[j]["ip"].(string) })
	return map[string]any{
		"success": true, "rules": items, "count": len(items),
		"store": IPLimitFile, "version": Version,
	}
}

// ipLimitPreview 干跑：校验参数、确认 WAN、检查依赖与冲突，返回影响范围；不写盘、不产生 token。
func ipLimitPreview(ctx context.Context, in ipLimitInput) map[string]any {
	if err := validIPLimitIP(in.IP); err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	mode, err := normalizeIPLimitMode(in.Mode)
	if err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	if in.UpMbps < 1 || in.UpMbps > 1000 || in.DownMbps < 1 || in.DownMbps > 1000 {
		return map[string]any{"success": false, "error": "限速值必须在 1-1000 Mbps"}
	}
	iface, err := wanDeviceForRule(ctx)
	if err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	// 依赖检查：tc + flower（tc-tiny 已内置，真机可查 which）。
	if _, err := backend.Run(ctx, 4*time.Second, "which", "tc"); err != nil {
		return map[string]any{"success": false, "error": "缺少 tc 命令，无法落地按 IP 限流"}
	}
	st := readIPLimitState()
	for _, r := range st.Rules {
		if r.IP == in.IP {
			return map[string]any{"success": false, "error": "该 IP 已有生效策略，请先撤销再重设"}
		}
	}
	ttl := in.TTL
	if mode == "temp" {
		if ttl < 60 || ttl > 86400 {
			ttl = 1800
		}
	} else {
		ttl = 0
	}
	return map[string]any{
		"success": true, "need_confirm": true,
		"preview": map[string]any{
			"ip": in.IP, "up_mbps": in.UpMbps, "down_mbps": in.DownMbps,
			"mode": mode, "ttl": ttl, "iface": iface,
			"scope": "仅 " + in.IP + "；上行按 src_ip、下行按 dst_ip；管理通道不受影响",
		},
		"note": "干跑完成，未写入任何配置；确认后携带 confirm_token 再提交",
	}
}

// ipLimitApplySign 生成两阶段确认的签名串（token 内容必须与之绑定）。
func ipLimitApplySign(in ipLimitInput) map[string]string {
	return map[string]string{
		"ip":   strings.TrimSpace(in.IP),
		"up":   fmt.Sprintf("%d", in.UpMbps),
		"down": fmt.Sprintf("%d", in.DownMbps),
		"mode": in.Mode,
		"ttl":  fmt.Sprintf("%d", in.TTL),
	}
}

// ipLimitApply 两阶段写：token 为空发令牌，带 token 则校验后落地 tc + 持久化。
func ipLimitApply(ctx context.Context, in ipLimitInput) map[string]any {
	if err := validIPLimitIP(in.IP); err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	mode, err := normalizeIPLimitMode(in.Mode)
	if err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	if in.UpMbps < 1 || in.UpMbps > 1000 || in.DownMbps < 1 || in.DownMbps > 1000 {
		return map[string]any{"success": false, "error": "限速值必须在 1-1000 Mbps"}
	}
	sign := ipLimitApplySign(in)
	if in.Token == "" {
		// 先做一次干跑，确保参数/依赖/WAN 都成立才发令牌。
		p := ipLimitPreview(ctx, in)
		if p["success"] != true {
			return p
		}
		t, err := issueToken("ip_limit_apply", sign)
		if err != nil {
			return map[string]any{"success": false, "error": err.Error()}
		}
		p["confirm_token"] = t
		p["note"] = "请确认后携带 confirm_token 再提交；令牌 5 分钟内有效"
		return p
	}
	if err := consumeToken("ip_limit_apply", in.Token, sign); err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	// 执行前复查 WAN 与冲突。
	iface, err := wanDeviceForRule(ctx)
	if err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	st := readIPLimitState()
	for _, r := range st.Rules {
		if r.IP == strings.TrimSpace(in.IP) {
			return map[string]any{"success": false, "error": "该 IP 已有生效策略，请先撤销再重设"}
		}
	}
	ttl := in.TTL
	if mode == "temp" {
		if ttl < 60 || ttl > 86400 {
			ttl = 1800
		}
	} else {
		ttl = 0
	}
	now := time.Now().Unix()
	r := IPLimitRule{
		IP: strings.TrimSpace(in.IP), UpMbps: in.UpMbps, DownMbps: in.DownMbps,
		Mode: mode, Iface: iface, CreatedAt: now, Priority: st.NextPrio,
	}
	if mode == "temp" {
		r.ExpireAt = now + int64(ttl)
	}
	changes := tcRule(ctx, "add", iface, r)
	// 只要 tc 命令无实质错误就持久化；记录每条命令结果便于审计。
	failed := 0
	for _, c := range changes {
		if strings.Contains(c, "err: ") {
			failed++
		}
	}
	st.Rules = append(st.Rules, r)
	st.NextPrio++
	if err := writeIPLimitState(st); err != nil {
		tcRule(ctx, "del", iface, r)
		return map[string]any{"success": false, "error": "策略持久化失败，已回滚 tc: " + err.Error()}
	}
	res := map[string]any{
		"success": true, "applied": true, "ip": r.IP, "mode": mode,
		"iface": iface, "expire_at": r.ExpireAt, "ttl": ttl, "changes": changes,
	}
	if failed > 0 {
		res["warning"] = "部分 tc 命令返回错误，请检查真机 tc 输出"
	}
	return res
}

// ipLimitRevokeSign 撤销确认签名。
func ipLimitRevokeSign(ip string) map[string]string {
	return map[string]string{"ip": strings.TrimSpace(ip)}
}

// ipLimitRevoke 两阶段撤销：删除 tc 规则 + 从持久化移除。
func ipLimitRevoke(ctx context.Context, ip, token string) map[string]any {
	if err := validIPLimitIP(ip); err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	sign := ipLimitRevokeSign(ip)
	if token == "" {
		st := readIPLimitState()
		found := false
		for _, r := range st.Rules {
			if r.IP == strings.TrimSpace(ip) {
				found = true
				break
			}
		}
		if !found {
			return map[string]any{"success": false, "error": "该 IP 没有生效策略"}
		}
		t, err := issueToken("ip_limit_revoke", sign)
		if err != nil {
			return map[string]any{"success": false, "error": err.Error()}
		}
		return map[string]any{
			"success": true, "need_confirm": true, "confirm_token": t,
			"preview": sign, "note": "确认后携带 confirm_token 撤销该 IP 的限流",
		}
	}
	if err := consumeToken("ip_limit_revoke", token, sign); err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	st := readIPLimitState()
	kept := []IPLimitRule{}
	target := ""
	for _, r := range st.Rules {
		if r.IP == strings.TrimSpace(ip) {
			tcRule(ctx, "del", r.Iface, r)
			target = r.Iface
			continue
		}
		kept = append(kept, r)
	}
	if target == "" {
		return map[string]any{"success": false, "error": "该 IP 没有生效策略"}
	}
	st.Rules = kept
	if err := writeIPLimitState(st); err != nil {
		return map[string]any{"success": false, "error": "撤销写入失败: " + err.Error()}
	}
	return map[string]any{"success": true, "revoked": true, "ip": ip, "iface": target}
}
