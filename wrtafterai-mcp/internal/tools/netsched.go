// netsched 域：router.net_diagnose / net_paths / net_flow_view / net_events。
// 全部为只读工具，沿用 policy readonly 级别与 Go SDK 结构化输出，不引入第二套返回格式。
package tools

import (
	"context"

	"github.com/gitHardie/wrtafterai-mcp/internal/netsched"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// netPayloadOutput 把 netsched 包的 map 结果放进稳定的结构化输出壳里。
type netPayloadOutput struct {
	Success bool           `json:"success"`
	Data    map[string]any `json:"data,omitempty"`
	Note    string         `json:"note,omitempty"`
}

func wrapNet(m map[string]any) (*mcp.CallToolResult, netPayloadOutput, error) {
	ok, _ := m["success"].(bool)
	note, _ := m["note"].(string)
	delete(m, "success")
	delete(m, "note")
	return nil, netPayloadOutput{Success: ok, Data: m, Note: note}, nil
}

type netDiagnoseInput struct {
	Target string `json:"target,omitempty"`
	Scope  string `json:"scope,omitempty"`
	Phase  string `json:"phase,omitempty"`
}

type netPathsInput struct{}

type netFlowViewInput struct {
	Range string `json:"range,omitempty"`
}

type netEventsInput struct {
	Filters map[string]any `json:"filters,omitempty"`
	Limit   int            `json:"limit,omitempty"`
}

func RegisterNetsched(s *mcp.Server) {
	mcp.AddTool(s, &mcp.Tool{
		Name: "router.net_diagnose",
		Description: "Diagnose a network problem (slow site, bandwidth contention) from connection-event evidence. " +
			"Returns observations (facts), hypotheses (inference), unknowns (evidence gaps) and recommendations. " +
			"May conclude that traffic control is NOT needed. Read-only: recommendations are never applied here; use net_qos_preview/apply after user confirmation.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in netDiagnoseInput) (*mcp.CallToolResult, netPayloadOutput, error) {
		c, err := netsched.Load(ctx)
		if err != nil {
			return nil, netPayloadOutput{Success: false, Note: briefErr(err)}, nil
		}
		d := netsched.Diagnose(ctx, c, in.Target, in.Scope, in.Phase)
		return nil, netPayloadOutput{Success: true, Data: map[string]any{
			"diagnosis_id": d.DiagnosisID, "target": d.Target, "status": d.Status,
			"summary": d.Summary, "observations": d.Observations,
			"hypotheses": d.Hypotheses, "unknowns": d.Unknowns,
			"recommendations": d.Recommendation, "need_control": d.NeedControl,
			"created_at": d.CreatedAt, "evidence": d.Evidence,
		}}, nil
	})

	mcp.AddTool(s, &mcp.Tool{
		Name:        "router.net_paths",
		Description: "Show currently decidable network paths: mode, dynamically enumerated WAN egress list (wans[]), and degradation reasons.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in netPathsInput) (*mcp.CallToolResult, netPayloadOutput, error) {
		c, err := netsched.Load(ctx)
		if err != nil {
			return nil, netPayloadOutput{Success: false, Note: briefErr(err)}, nil
		}
		d := netsched.DetectCached(ctx, c)
		return nil, netPayloadOutput{Success: true, Data: map[string]any{
			"mode": d.Mode, "detected_mode": d.DetectedMode,
			"wan_count": d.WanCount, "wans": d.Wans,
			"part_ready": d.PartReady, "reasons": d.Reasons,
		}}, nil
	})

	mcp.AddTool(s, &mcp.Tool{
		Name:        "router.net_flow_view",
		Description: "Aggregated live flow view (nodes/links/metrics/events) shared with the LuCI panel; range: 10min|1h|6h|24h|7d.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in netFlowViewInput) (*mcp.CallToolResult, netPayloadOutput, error) {
		c, err := netsched.Load(ctx)
		if err != nil {
			return nil, netPayloadOutput{Success: false, Note: briefErr(err)}, nil
		}
		return wrapNet(netsched.FlowView(ctx, c, in.Range))
	})

	mcp.AddTool(s, &mcp.Tool{
		Name: "router.net_events",
		Description: "Query historical connection events: which device accessed which domain, which rule/chain/egress it used, " +
			"and how many bytes. Filters: dev, path, q, link, conf, since, until, dp, min_down, sort, odd, egress, gran, top_n. " +
			"Short connections may be missed; not a complete traffic audit.",
	}, func(ctx context.Context, req *mcp.CallToolRequest, in netEventsInput) (*mcp.CallToolResult, netPayloadOutput, error) {
		c, err := netsched.Load(ctx)
		if err != nil {
			return nil, netPayloadOutput{Success: false, Note: briefErr(err)}, nil
		}
		limit := in.Limit
		if limit <= 0 || limit > 200 {
			limit = 50
		}
		return wrapNet(netsched.Query(ctx, c, in.Filters, 1, limit))
	})
}
