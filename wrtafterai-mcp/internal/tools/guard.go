// guard.go：工具级权限元数据、Bearer token 拦截与写操作二次确认存储。
package tools

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sync"
	"time"

	"github.com/gitHardie/wrtafterai-mcp/internal/audit"
	"github.com/gitHardie/wrtafterai-mcp/internal/policy"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Risk 用于文档与 UI 提示，不单独参与权限判定。
type Risk string

const (
	RiskSafe     Risk = "safe"
	RiskModerate Risk = "moderate"
	RiskDanger   Risk = "danger"
)

// Spec 是工具注册时声明的权限信息。所有写工具必须通过 Guard.AddTool 注册。
type Spec struct {
	Name  string
	Level policy.Level
	Risk  Risk
}

// Specs 保存全部受控工具的元数据，供测试与文档生成读取。
var Specs = map[string]Spec{}

// RegisterSpec 登记工具权限；重复登记同一名称时后一次覆盖。
func RegisterSpec(spec Spec) {
	Specs[spec.Name] = spec
}

// Guard 包装写工具：先校验 token 级别，再调用真正的 handler。
type Guard struct {
	Pol   *policy.Policy
	Audit *audit.Logger
}

// AddGuardedTool 注册一个受控工具，并在调用前执行 token 级别校验和审计。
func AddGuardedTool[In, Out any](g *Guard, s *mcp.Server, spec Spec, tool *mcp.Tool, h mcp.ToolHandlerFor[In, Out]) {
	RegisterSpec(spec)
	wrapped := func(ctx context.Context, req *mcp.CallToolRequest, in In) (*mcp.CallToolResult, Out, error) {
		start := time.Now()
		tok, ok := policy.TokenFromContext(ctx)
		allowed := ok && g != nil && g.Pol != nil && g.Pol.Allowed(tok, spec.Level)
		if g != nil && g.Audit != nil {
			entry := audit.Entry{
				Token:     tokenName(tok),
				Tool:      spec.Name,
				Level:     string(spec.Level),
				Allowed:   allowed,
				LatencyMS: time.Since(start).Milliseconds(),
			}
			if !allowed {
				entry.Error = "permission denied"
			}
			g.Audit.Log(entry)
		}
		if !allowed {
			var zero Out
			msg := "permission denied: this tool requires a write-level token"
			if spec.Level == policy.LevelReadonly {
				msg = "permission denied: missing authenticated token"
			}
			return &mcp.CallToolResult{
				IsError: true,
				Content: []mcp.Content{&mcp.TextContent{Text: msg}},
			}, zero, nil
		}
		res, out, err := h(ctx, req, in)
		if g != nil && g.Audit != nil && err != nil {
			g.Audit.Log(audit.Entry{Token: tokenName(tok), Tool: spec.Name, Level: string(spec.Level), Allowed: true, Error: briefErr(err)})
		}
		return res, out, err
	}
	mcp.AddTool(s, tool, wrapped)
}

func tokenName(t *policy.Token) string {
	if t == nil || t.Name == "" {
		return "unknown"
	}
	return t.Name
}

// ---- 写操作二次确认 ----

type pendingItem struct {
	Tool    string
	Token   string
	Payload json.RawMessage
	Summary string
	Expires time.Time
}

// PendingStore 在进程内保存干跑产生的变更预览；MCP HTTP 为无状态模式，change_id 仅短时有效。
type PendingStore struct {
	mu    sync.Mutex
	items map[string]pendingItem
}

var pending = &PendingStore{items: map[string]pendingItem{}}

// Create 保存一次预览，返回 change_id。
func (p *PendingStore) Create(tool, token string, payload any, summary string) string {
	b, _ := json.Marshal(payload)
	id := randomID()
	p.mu.Lock()
	defer p.mu.Unlock()
	for k, v := range p.items {
		if time.Now().After(v.Expires) {
			delete(p.items, k)
		}
	}
	p.items[id] = pendingItem{Tool: tool, Token: token, Payload: b, Summary: summary, Expires: time.Now().Add(5 * time.Minute)}
	return id
}

// Consume 校验并取出预览；校验通过后立即删除，防止重放。
func (p *PendingStore) Consume(id, tool, token string) (json.RawMessage, string, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	it, ok := p.items[id]
	if !ok || time.Now().After(it.Expires) || it.Tool != tool || it.Token != token {
		delete(p.items, id)
		return nil, "", false
	}
	delete(p.items, id)
	return it.Payload, it.Summary, true
}

func randomID() string {
	b := make([]byte, 12)
	if _, err := rand.Read(b); err == nil {
		return hex.EncodeToString(b)
	}
	return fmt.Sprintf("p%d", time.Now().UnixNano())
}

// ConfirmInput 是所有写工具输入结构应嵌入的公共字段。
type ConfirmInput struct {
	DryRun   bool   `json:"dry_run,omitempty"`
	Confirm  bool   `json:"confirm,omitempty"`
	ChangeID string `json:"change_id,omitempty"`
}

// PreviewResult 是干跑阶段统一返回结构。
type PreviewResult struct {
	DryRun   bool   `json:"dry_run"`
	ChangeID string `json:"change_id"`
	Summary  string `json:"summary"`
	Hint     string `json:"hint"`
}

// resolveConfirm 统一处理 dry-run → confirm 两段式写操作。
// 返回 payload、是否进入执行阶段、以及干跑预览；调用方在 confirm=true 时执行真实变更。
func resolveConfirm[P any](ctx context.Context, tool string, in ConfirmInput, payload P, summary string) (P, bool, PreviewResult, error) {
	var zero P
	tok, _ := policy.TokenFromContext(ctx)
	name := tokenName(tok)

	if in.Confirm && in.ChangeID != "" {
		raw, _, ok := pending.Consume(in.ChangeID, tool, name)
		if !ok {
			return zero, false, PreviewResult{}, fmt.Errorf("change_id 无效或已过期，请重新 dry-run")
		}
		var stored P
		if err := json.Unmarshal(raw, &stored); err != nil {
			return zero, false, PreviewResult{}, fmt.Errorf("预览数据损坏: %w", err)
		}
		return stored, true, PreviewResult{}, nil
	}

	id := pending.Create(tool, name, payload, summary)
	return payload, false, PreviewResult{
		DryRun:   true,
		ChangeID: id,
		Summary:  summary,
		Hint:     "请带上 change_id 并设置 confirm=true 再次调用以执行",
	}, nil
}
