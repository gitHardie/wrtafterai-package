package netsched

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
)

// 允许写入的 UCI option 白名单；派生字段、门闩与 secret 都不在此列。
var allowedOptions = map[string]string{
	"enabled": "main", "collect": "main", "mode": "main",
	"freq": "main", "keep": "main", "dnslog": "main", "wifi": "main",
	"history": "main", "mask": "main", "quota_mb": "main",
	"exclude_devices": "main", "exclude_domains": "main",
	"refresh": "main", "anim": "main", "show_unknown": "main",
	"density": "main", "gran": "main", "oc": "main", "multiwan": "main",
	"port": "api", "timeout": "api", "secret_mode": "api",
}

var enumOptions = map[string][]string{
	"mode":        {"auto", "full", "multiwan", "minimal"},
	"freq":        {"1", "2", "5"},
	"keep":        {"24", "72", "168"},
	"refresh":     {"1", "3", "10"},
	"timeout":     {"1", "3", "5"},
	"density":     {"normal", "compact"},
	"gran":        {"hour", "10min"},
	"secret_mode": {"auto", "manual"},
}

var boolOptions = map[string]bool{
	"enabled": true, "collect": true, "dnslog": true, "wifi": true,
	"history": true, "mask": true, "anim": true, "show_unknown": true,
	"oc": true, "multiwan": true,
}

func sanitizeOption(k, v string) (string, error) {
	section, ok := allowedOptions[k]
	if !ok {
		return "", fmt.Errorf("不允许写入的字段：%s", k)
	}
	if len(v) > 1024 || strings.ContainsAny(v, "\n\r\x00") {
		return "", fmt.Errorf("字段 %s 的值非法", k)
	}
	if allowed, ok := enumOptions[k]; ok {
		for _, a := range allowed {
			if v == a {
				return section, nil
			}
		}
		return "", fmt.Errorf("字段 %s 的取值非法：%s", k, v)
	}
	if boolOptions[k] {
		if v != "0" && v != "1" {
			return "", fmt.Errorf("字段 %s 必须是 0/1", k)
		}
		return section, nil
	}
	switch k {
	case "port":
		if !isIntIn(v, 1, 65535) {
			return "", fmt.Errorf("端口必须在 1-65535")
		}
	case "quota_mb":
		if !isIntIn(v, 64, 8192) {
			return "", fmt.Errorf("quota_mb 必须在 64-8192")
		}
	case "exclude_devices", "exclude_domains":
		if strings.ContainsAny(v, "'\"`$(){};|&<>\\") {
			return "", fmt.Errorf("排除规则含非法字符")
		}
	}
	return section, nil
}

func isIntIn(s string, lo, hi int) bool {
	// 必须完整匹配，Sscanf("%d") 会把 "9090abc" 当成 9090 而放行脏值写进 UCI。
	n, err := strconv.Atoi(s)
	if err != nil {
		return false
	}
	return n >= lo && n <= hi
}

func normalizePatch(in map[string]any) (map[string]string, error) {
	out := map[string]string{}
	for k, v := range in {
		s := toString(v)
		if _, err := sanitizeOption(k, s); err != nil {
			return nil, err
		}
		out[k] = s
	}
	return out, nil
}

// ---- 两阶段二次确认 ----

const tokenTTL = 300 // 秒

func issueToken(kind string, data map[string]string) (string, error) {
	b, err := os.ReadFile("/proc/sys/kernel/random/uuid")
	if err != nil {
		return "", fmt.Errorf("无法生成确认令牌（固件 BusyBox 无 od，统一用 uuid）")
	}
	t := strings.ReplaceAll(strings.TrimSpace(string(b)), "-", "")
	if len(t) < 24 {
		return "", fmt.Errorf("无法生成有效的确认令牌")
	}
	token := t[:24]
	_ = os.MkdirAll(TokenDir, 0700)
	body := map[string]any{"kind": kind, "ts": time.Now().Unix(), "data": data}
	j, _ := json.Marshal(body)
	if err := os.WriteFile(filepath.Join(TokenDir, token), j, 0600); err != nil {
		return "", err
	}
	return token, nil
}

func consumeToken(kind, token string, data map[string]string) error {
	if len(token) != 24 {
		return fmt.Errorf("确认令牌格式非法")
	}
	for _, r := range token {
		if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f') {
			return fmt.Errorf("确认令牌格式非法")
		}
	}
	p := filepath.Join(TokenDir, token)
	b, err := os.ReadFile(p)
	if err != nil {
		return fmt.Errorf("确认令牌不存在或已使用")
	}
	var body struct {
		Kind string            `json:"kind"`
		Ts   int64             `json:"ts"`
		Data map[string]string `json:"data"`
	}
	if json.Unmarshal(b, &body) != nil || body.Kind != kind {
		return fmt.Errorf("确认令牌无效")
	}
	if time.Now().Unix()-body.Ts > tokenTTL {
		_ = os.Remove(p)
		return fmt.Errorf("确认令牌已过期")
	}
	if len(body.Data) != len(data) {
		return fmt.Errorf("确认内容与写入内容不一致")
	}
	for k, v := range data {
		if body.Data[k] != v {
			return fmt.Errorf("确认内容与写入内容不一致")
		}
	}
	_ = os.Remove(p)
	return nil
}

func backupUCI() (string, error) {
	b, err := os.ReadFile("/etc/config/" + UCIConfig)
	if err != nil {
		return "", err
	}
	_ = os.MkdirAll(BackupDir, 0700)
	p := filepath.Join(BackupDir, UCIConfig+"-"+time.Now().Format("20060102150405"))
	if err := os.WriteFile(p, b, 0600); err != nil {
		return "", err
	}
	return p, nil
}

func rollbackUCI(p string) {
	b, err := os.ReadFile(p)
	if err == nil {
		_ = os.WriteFile("/etc/config/"+UCIConfig, b, 0644)
	}
}

// applyPatch 写 UCI（参数数组，不经 shell），失败回滚；dnslog 同步 dhcp 开关。
func applyPatch(ctx context.Context, patch map[string]string) (string, error) {
	if len(patch) == 0 {
		return "", fmt.Errorf("没有需要写入的配置")
	}
	backup, err := backupUCI()
	if err != nil {
		return "", fmt.Errorf("配置备份失败：%s", err.Error())
	}
	rollback := func(e error) (string, error) {
		rollbackUCI(backup)
		return "", e
	}
	for k, v := range patch {
		section, err := sanitizeOption(k, v)
		if err != nil {
			return rollback(err)
		}
		if _, err := backend.Run(ctx, 3*time.Second, "uci", "-q", "set", UCIConfig+"."+section+"."+k+"="+v); err != nil {
			return rollback(fmt.Errorf("%s 写入失败：%s", k, err.Error()))
		}
	}
	if _, err := backend.Run(ctx, 3*time.Second, "uci", "-q", "commit", UCIConfig); err != nil {
		return rollback(fmt.Errorf("UCI 提交失败：%s", err.Error()))
	}
	// dnslog 是唯一允许触及其它 UCI 包的动作，且需二次确认后才发生。
	if v, ok := patch["dnslog"]; ok {
		if _, err := backend.Run(ctx, 3*time.Second, "uci", "-q", "set", "dhcp.@dnsmasq[0].logqueries="+v); err == nil {
			_, _ = backend.Run(ctx, 3*time.Second, "uci", "-q", "commit", "dhcp")
		}
	}
	return backup, nil
}

// ConfigSet：不带 token 返回预览与 confirm_token；带 token 校验后才写。
func ConfigSet(ctx context.Context, c Config, token string, patchIn map[string]any, secret string) map[string]any {
	patch, err := normalizePatch(patchIn)
	if err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	// 用户没改任何项时点「应用配置」是正常操作，不该发令牌再在确认时失败。
	if len(patch) == 0 {
		return map[string]any{
			"success": true, "applied": 0, "need_confirm": false,
			"note": "没有需要保存的更改",
		}
	}
	if token == "" {
		t, err := issueToken("config_set", patch)
		if err != nil {
			return map[string]any{"success": false, "error": err.Error()}
		}
		return map[string]any{
			"success": true, "need_confirm": true, "confirm_token": t,
			"preview": patch, "note": "请确认后携带 confirm_token 再提交；令牌 5 分钟内有效",
		}
	}
	if err := consumeToken("config_set", token, patch); err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	if _, err := applyPatch(ctx, patch); err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	// manual 模式的 secret 只写 600 权限文件，不进 UCI、不进返回、不进日志。
	secretSet := false
	if patch["secret_mode"] == "manual" && secret != "" {
		if len(secret) <= 256 && !strings.ContainsAny(secret, "\n\r") {
			_ = os.MkdirAll(filepath.Dir(SecretFile), 0700)
			if os.WriteFile(SecretFile, []byte(secret), 0600) == nil {
				secretSet = true
			}
		}
	}
	return map[string]any{"success": true, "applied": len(patch), "secret_set": secretSet, "note": "已写入 UCI，采集器下一轮热生效"}
}

// WizardApply：向导第 5 步一次性写入，置 wizard_done/wizard_at；幂等可重跑。
func WizardApply(ctx context.Context, c Config, token string, payload map[string]any) map[string]any {
	patchIn := map[string]any{}
	if p, ok := payload["patch"].(map[string]any); ok {
		patchIn = p
	} else {
		for k, v := range payload {
			if _, ok := allowedOptions[k]; ok {
				patchIn[k] = v
			}
		}
	}
	patch, err := normalizePatch(patchIn)
	if err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	if token == "" {
		t, err := issueToken("wizard_apply", patch)
		if err != nil {
			return map[string]any{"success": false, "error": err.Error()}
		}
		return map[string]any{
			"success": true, "need_confirm": true, "confirm_token": t,
			"preview": patch, "note": "向导汇总：确认后写入配置，令牌 5 分钟内有效",
		}
	}
	if err := consumeToken("wizard_apply", token, patch); err != nil {
		return map[string]any{"success": false, "error": err.Error()}
	}
	// 向导可以一项都不改（全部用默认值），但仍要完成向导、写入 wizard_done，
	// 否则每次打开插件都会重新被赶回向导。
	if len(patch) > 0 {
		if _, err := applyPatch(ctx, patch); err != nil {
			return map[string]any{"success": false, "error": err.Error()}
		}
	}
	now := time.Now().UTC().Format(time.RFC3339)
	for _, kv := range []string{
		UCIConfig + ".main.wizard_done=1",
		UCIConfig + ".main.wizard_at=" + now,
	} {
		if _, err := backend.Run(ctx, 3*time.Second, "uci", "-q", "set", kv); err != nil {
			return map[string]any{"success": false, "error": "向导标记写入失败：" + err.Error()}
		}
	}
	if _, err := backend.Run(ctx, 3*time.Second, "uci", "-q", "commit", UCIConfig); err != nil {
		return map[string]any{"success": false, "error": "向导标记提交失败：" + err.Error()}
	}
	// manual 模式的 secret 只写 600 权限文件，不进 UCI、不进返回、不进日志。
	secretSet := false
	if sm, ok := payload["secret_mode"]; ok && toString(sm) == "manual" {
		if sec, ok := payload["secret"]; ok {
			s := strings.TrimSpace(toString(sec))
			if s != "" && len(s) <= 256 && !strings.ContainsAny(s, "\n\r") {
				_ = os.MkdirAll(filepath.Dir(SecretFile), 0700)
				if os.WriteFile(SecretFile, []byte(s), 0600) == nil {
					secretSet = true
				}
			}
		}
	}
	return map[string]any{
		"success": true, "applied": len(patch), "wizard_done": true,
		"wizard_at": now, "secret_set": secretSet,
		"note": "向导配置已写入；采集器下一轮热生效",
	}
}
