// logtools.go：日志检索与统计（只读增强）。
package tools

import (
	"context"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
	"github.com/gitHardie/wrtafterai-mcp/internal/policy"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

var logLevelRE = regexp.MustCompile(`(?i)\b(info|notice|warn|warning|err|error|crit|alert|emerg|debug)\b`)

type logSearchInput struct {
	Keyword      string `json:"keyword,omitempty"`
	Level        string `json:"level,omitempty"`
	Service      string `json:"service,omitempty"`
	SinceMinutes int    `json:"since_minutes,omitempty"`
	Lines        int    `json:"lines,omitempty"`
}

type logSearchOutput struct {
	Lines []string `json:"lines"`
	Total int      `json:"total"`
	Note  string   `json:"note,omitempty"`
}

func readSyslog(ctx context.Context) ([]string, error) {
	raw, err := backend.Run(ctx, 10*time.Second, "logread")
	if err != nil {
		return nil, err
	}
	lines := strings.Split(raw, "\n")
	out := make([]string, 0, len(lines))
	for _, l := range lines {
		if strings.TrimSpace(l) != "" {
			out = append(out, strings.TrimRight(l, "\r"))
		}
	}
	return out, nil
}

func logSearchHandler(ctx context.Context, req *mcp.CallToolRequest, in logSearchInput) (*mcp.CallToolResult, logSearchOutput, error) {
	out := logSearchOutput{Lines: []string{}}
	lines, err := readSyslog(ctx)
	if err != nil {
		out.Note = "logread 不可用: " + briefErr(err)
		return nil, out, nil
	}
	kw := strings.ToLower(in.Keyword)
	lvl := strings.ToLower(in.Level)
	svc := strings.ToLower(in.Service)

	for _, line := range lines {
		if kw != "" && !strings.Contains(strings.ToLower(line), kw) {
			continue
		}
		if lvl != "" && !strings.Contains(strings.ToLower(line), lvl) {
			continue
		}
		if svc != "" && !strings.Contains(strings.ToLower(line), svc) {
			continue
		}
		out.Lines = append(out.Lines, line)
	}
	total := len(out.Lines)
	limit := in.Lines
	if limit < 10 || limit > 500 {
		limit = 100
	}
	if len(out.Lines) > limit {
		out.Lines = out.Lines[len(out.Lines)-limit:]
	}
	out.Total = total
	if total > limit {
		out.Note = "仅返回最近 100 条匹配记录；可用 keyword/service 缩小范围"
	}
	return nil, out, nil
}

type logStatsInput struct {
	SinceMinutes int `json:"since_minutes,omitempty"`
}

type logStatsOutput struct {
	Total      int            `json:"total"`
	ByLevel    map[string]int `json:"by_level"`
	TopSources []sourceCount  `json:"top_sources"`
	Note       string         `json:"note,omitempty"`
}

type sourceCount struct {
	Source string `json:"source"`
	Count  int    `json:"count"`
}

func logStatsHandler(ctx context.Context, req *mcp.CallToolRequest, in logStatsInput) (*mcp.CallToolResult, logStatsOutput, error) {
	out := logStatsOutput{ByLevel: map[string]int{}, TopSources: []sourceCount{}}
	lines, err := readSyslog(ctx)
	if err != nil {
		out.Note = "logread 不可用: " + briefErr(err)
		return nil, out, nil
	}
	sources := map[string]int{}
	for _, line := range lines {
		out.Total++
		if m := logLevelRE.FindStringSubmatch(line); len(m) > 1 {
			k := strings.ToLower(m[1])
			if k == "warning" {
				k = "warn"
			}
			if k == "err" {
				k = "error"
			}
			out.ByLevel[k]++
		}
		// syslog 形如 "daemon.err dropbear[123]: ..."，取 ": " 前的最后一段作为来源。
		src := "unknown"
		if i := strings.Index(line, ": "); i > 0 {
			fields := strings.Fields(line[:i])
			if len(fields) > 0 {
				src = fields[len(fields)-1]
				if j := strings.Index(src, "["); j > 0 {
					src = src[:j]
				}
			}
		}
		sources[src]++
	}
	for src, count := range sources {
		out.TopSources = append(out.TopSources, sourceCount{Source: src, Count: count})
	}
	sort.Slice(out.TopSources, func(i, j int) bool {
		if out.TopSources[i].Count == out.TopSources[j].Count {
			return out.TopSources[i].Source < out.TopSources[j].Source
		}
		return out.TopSources[i].Count > out.TopSources[j].Count
	})
	if len(out.TopSources) > 10 {
		out.TopSources = out.TopSources[:10]
	}
	return nil, out, nil
}

// RegisterLogTools 注册日志检索与统计工具。
func RegisterLogTools(s *mcp.Server, g *Guard) {
	AddGuardedTool(g, s, Spec{Name: "router.log_search", Level: policy.LevelReadonly, Risk: RiskSafe}, &mcp.Tool{
		Name:        "router.log_search",
		Description: "Search system log by keyword, level or service. Returns matching lines (max 500).",
	}, logSearchHandler)

	AddGuardedTool(g, s, Spec{Name: "router.log_stats", Level: policy.LevelReadonly, Risk: RiskSafe}, &mcp.Tool{
		Name:        "router.log_stats",
		Description: "Summarize system log by severity level and top emitting services.",
	}, logStatsHandler)
}
