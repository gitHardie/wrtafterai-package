// Package netsched：连接事件采集、路径视图与回溯查询；V0.2 另经 MCP 受控写工具提供 QoS 调控。
// 本包本身只读（采集/检测/查询），QoS 写工具在 tools/netqos.go，共用同一套 Guard。
// 配置、检测、采集、查询共用本包；ucode 只做参数校验与转发，不实现业务逻辑。
package netsched

import (
	"context"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
)

const (
	// UCIConfig 是插件配置文件名（/etc/config/wrtafterai-netsched）。
	UCIConfig = "wrtafterai-netsched"
	// DataRoot 是数据分区上的日志根目录；分区未 ready 时绝不写此路径。
	DataRoot = "/mnt/data/wrtafterai/netsched"
	// TokenDir 存放两阶段二次确认的一次性令牌。
	TokenDir = "/tmp/wrtafterai-netsched/tokens"
	// BackupDir 存放写 UCI 前的备份。
	BackupDir = "/tmp/wrtafterai-netsched/backup"
	// SecretFile 仅在 secret_mode=manual 时生成（600）。
	SecretFile = "/etc/wrtafterai/netsched/api.secret"
	// Version 与 LuCI 包 PKG_VERSION 对齐。
	Version = "0.2.4"
)

// APIReadonly 是硬编码的只读接口白名单（不可配置、不可编辑）。
var APIReadonly = []string{
	"GET /configs", "GET /connections", "GET /traffic",
	"GET /rules", "GET /proxies", "GET /dns/query",
}

// Config 是 /etc/config/wrtafterai-netsched 的类型化视图。
type Config struct {
	Enabled       bool
	Collect       bool
	DNSLog        bool
	WiFi          bool
	History       bool
	Mask          bool
	Anim          bool
	ShowUnknown   bool
	Write         bool
	AIWrite       bool
	OC            bool
	MultiWAN      bool
	Mode          string
	DetectedMode  string
	WizardDone    bool
	WizardAt      string
	Density       string
	Gran          string
	SecretMode    string
	Freq          int
	Keep          int
	Refresh       int
	QuotaMB       int
	Port          int
	Timeout       int
	ExcludeDev    []string
	ExcludeDomain []string
}

func defaults() Config {
	return Config{
		Enabled: true, Collect: true, WiFi: true, History: true,
		Anim: true, ShowUnknown: true, OC: true,
		Mode: "auto", Density: "normal", Gran: "hour", SecretMode: "auto",
		Freq: 2, Keep: 24, Refresh: 3, QuotaMB: 512, Port: 9090, Timeout: 3,
	}
}

func boolVal(s string, d bool) bool {
	switch strings.TrimSpace(s) {
	case "1", "true", "yes", "on":
		return true
	case "0", "false", "no", "off":
		return false
	}
	return d
}

func intVal(s string, d int) int {
	n, err := strconv.Atoi(strings.TrimSpace(s))
	if err != nil {
		return d
	}
	return n
}

func oneOf(s string, d string, allowed ...string) string {
	s = strings.TrimSpace(s)
	for _, a := range allowed {
		if s == a {
			return s
		}
	}
	return d
}

// PartReady 判断数据分区是否 ready；只有 ready 才允许落盘，否则绝不写 overlay。
func PartReady(ctx context.Context) bool {
	v, err := backend.UCIGet(ctx, "wrtafterai.data.status")
	return err == nil && strings.TrimSpace(v) == "ready"
}

// Load 读取 UCI 并做约束联动。每轮采集都会调用（本地 uci 命令，开销可忽略）。
func Load(ctx context.Context) (Config, error) {
	c := defaults()
	out, err := backend.UCIShow(ctx, UCIConfig)
	if err != nil {
		// 配置缺失不应导致后端不可用，用默认值继续；错误在 status 里体现。
		return c, nil
	}
	vals := map[string]string{}
	for _, line := range strings.Split(out, "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok {
			continue
		}
		k = strings.TrimPrefix(k, UCIConfig+".")
		if i := strings.IndexByte(k, '.'); i >= 0 {
			k = k[i+1:]
		}
		vals[k] = strings.Trim(strings.TrimSpace(v), "'\"")
	}
	get := func(k string) string { return vals[k] }

	c.Enabled = boolVal(get("enabled"), true)
	c.Collect = boolVal(get("collect"), true)
	c.DNSLog = boolVal(get("dnslog"), false)
	c.WiFi = boolVal(get("wifi"), true)
	c.History = boolVal(get("history"), true)
	c.Mask = boolVal(get("mask"), false)
	c.Anim = boolVal(get("anim"), true)
	c.ShowUnknown = boolVal(get("show_unknown"), true)
	c.OC = boolVal(get("oc"), true)
	c.MultiWAN = boolVal(get("multiwan"), false)
	c.WizardDone = boolVal(get("wizard_done"), false)
	c.WizardAt = get("wizard_at")
	c.Mode = oneOf(get("mode"), "auto", "auto", "full", "multiwan", "minimal")
	c.DetectedMode = oneOf(get("detected_mode"), "", "full", "multiwan", "minimal")
	c.Density = oneOf(get("density"), "normal", "normal", "compact")
	c.Gran = oneOf(get("gran"), "hour", "hour", "10min")
	c.SecretMode = oneOf(get("secret_mode"), "auto", "auto", "manual")
	c.Freq = oneOfInt(get("freq"), 2, 1, 2, 5)
	c.Keep = oneOfInt(get("keep"), 24, 24, 72, 168)
	c.Refresh = oneOfInt(get("refresh"), 3, 1, 3, 10)
	c.Timeout = oneOfInt(get("timeout"), 3, 1, 3, 5)
	c.QuotaMB = clampInt(intVal(get("quota_mb"), 512), 64, 8192)
	c.Port = clampInt(intVal(get("port"), 9090), 1, 65535)
	split := func(s string) []string {
		return strings.FieldsFunc(s, func(r rune) bool { return r == ' ' || r == '\t' || r == ',' || r == '\n' })
	}
	c.ExcludeDev = split(get("exclude_devices"))
	c.ExcludeDomain = split(get("exclude_domains"))

	// 门闩：UI 的通用写/AI 写开关不开放（QoS 调控走独立 MCP 受控工具，不依赖此开关），恒为 0 以免撒谎。
	c.Write, c.AIWrite = false, false
	// 分区未 ready 时保留期强制回落 24h。
	if !PartReady(ctx) {
		c.Keep = 24
	}
	return c, nil
}

func oneOfInt(s string, d int, allowed ...int) int {
	n := intVal(s, d)
	for _, a := range allowed {
		if n == a {
			return n
		}
	}
	return d
}

func clampInt(n, lo, hi int) int {
	if n < lo {
		return lo
	}
	if n > hi {
		return hi
	}
	return n
}

// Public 返回可给前端/AI 的配置视图：不含任何 secret 明文。
func (c Config) Public(secretSet bool) map[string]any {
	return map[string]any{
		"enabled": c.Enabled, "collect": c.Collect, "mode": c.Mode,
		"detected_mode": c.DetectedMode, "wizard_done": c.WizardDone, "wizard_at": c.WizardAt,
		"freq": c.Freq, "keep": c.Keep, "dnslog": c.DNSLog, "wifi": c.WiFi,
		"history": c.History, "mask": c.Mask, "quota_mb": c.QuotaMB,
		"exclude_devices": strings.Join(c.ExcludeDev, " "),
		"exclude_domains": strings.Join(c.ExcludeDomain, " "),
		"refresh":         c.Refresh, "anim": c.Anim, "show_unknown": c.ShowUnknown,
		"density": c.Density, "gran": c.Gran,
		// write / ai_write 为保留门闩：恒 false，不驱动任何写路径。
		// QoS / 限流写操作走 netsched 独立子命令（文件令牌 + 备份 + 审计），与这两个字段无关。
		"write": false, "ai_write": false,
		"oc": c.OC, "multiwan": c.MultiWAN,
		"port": c.Port, "timeout": c.Timeout, "secret_mode": c.SecretMode,
		"secret_set": secretSet, "api_readonly": APIReadonly,
		"version": Version,
	}
}

// ReadSecret 运行时读取凭据：auto 直接读 OpenClash UCI，不复制、不落盘、不进日志。
func ReadSecret(ctx context.Context, c Config) string {
	if c.SecretMode == "manual" {
		b, err := os.ReadFile(SecretFile)
		if err != nil {
			return ""
		}
		return strings.TrimSpace(string(b))
	}
	s, err := backend.UCIGet(ctx, "openclash.config.dashboard_password")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(s)
}

// APIBase 是 Mihomo external-controller 的本机地址（不对外暴露）。
func (c Config) APIBase() string {
	return "http://127.0.0.1:" + strconv.Itoa(c.Port)
}

func (c Config) APITimeout() time.Duration {
	return time.Duration(c.Timeout) * time.Second
}
