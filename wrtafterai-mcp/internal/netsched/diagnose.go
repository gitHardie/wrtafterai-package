package netsched

import (
	"context"
	"strings"
	"time"
)

// Diagnosis 严格区分事实(observations)/推断(hypotheses)/未知(unknowns)。
type Diagnosis struct {
	DiagnosisID    string      `json:"diagnosis_id"`
	Target         string      `json:"target"`
	Status         string      `json:"status"`
	Summary        string      `json:"summary"`
	Observations   []string    `json:"observations"`
	Hypotheses     []string    `json:"hypotheses"`
	Unknowns       []string    `json:"unknowns"`
	Recommendation []string    `json:"recommendations"`
	CreatedAt      int64       `json:"created_at"`
	NeedControl    bool        `json:"need_control"`
	Evidence       []ConnEvent `json:"evidence,omitempty"`
}

// AIContext 把选中的链路/目标打包为诊断输入上下文，不填推测值。
func AIContext(ctx context.Context, c Config, eventID, target string) map[string]any {
	d := DetectCached(ctx, c)
	store := SharedStore(d.PartReady)
	rows, _ := store.Read(time.Now().Unix()-86400, 0)
	// event_id 与 target 都为空 = 总览页「让 AI 诊断当前流量」，取最近事件作为全局上下文。
	global := eventID == "" && target == ""
	sel := []ConnEvent{}
	for _, e := range rows {
		if eventID != "" && e.ID == eventID {
			sel = append(sel, e)
		} else if eventID == "" && target != "" && (strings.Contains(e.Host, target) || strings.Contains(e.DIP, target)) {
			sel = append(sel, e)
		} else if global {
			sel = append(sel, e)
		}
	}
	if len(sel) > 50 {
		if global {
			// rows 按时间升序，取尾部 50 条并倒序，最新的排最前。
			sel = sel[len(sel)-50:]
			for i, j := 0, len(sel)-1; i < j; i, j = i+1, j-1 {
				sel[i], sel[j] = sel[j], sel[i]
			}
		} else {
			sel = sel[:50]
		}
	}
	unknowns := []string{"端侧进程名不属于本插件能力范围", "HTTPS 页面内容不可见", "捕获率受采集频率限制"}
	seen := map[string]bool{}
	for _, e := range sel {
		if e.FakeIP {
			unknowns = append(unknowns, "fake-ip 掩盖真实目的 IP")
			break
		}
	}
	obs := []string{}
	for _, e := range sel {
		if e.Host != "" && !seen[e.Host] {
			seen[e.Host] = true
			obs = append(obs, e.Host+" 经 "+pathKey(e)+" 出口 "+orUnknown(e.Egress))
		}
	}
	return map[string]any{
		"success": true, "target": target, "event_id": eventID,
		"observations": obs, "evidence": sel, "unknowns": unknowns,
		"mode": d.Mode, "wans": d.Wans, "degraded_reasons": d.Reasons,
		"scope": map[string]bool{"global": global},
		"note":  "事实来自连接事件；推断与未知必须分开表述",
	}
}

func orUnknown(s string) string {
	if s == "" {
		return "未知"
	}
	return s
}

// Diagnose 一阶段快检：接口/WAN/流量/DNS/代理状态 → 事实/推断/未知分层。
// 硬规则：允许得出「不需要调控」；本工具只读，只给建议。真正的 QoS 调控在 tools/netqos.go，
// 需另行 preview + 用户确认 + apply，不由诊断直接执行。
func Diagnose(ctx context.Context, c Config, target, scope, phase string) Diagnosis {
	d := DetectCached(ctx, c)
	state, note := GetCollectorState()
	dg := Diagnosis{
		DiagnosisID: "diag_" + time.Now().Format("20060102150405"),
		Target:      target, Status: "ok", Summary: "未发现需要调控的本地带宽竞争",
		Observations: []string{}, Hypotheses: []string{}, Unknowns: []string{},
		Recommendation: []string{}, CreatedAt: time.Now().Unix(), Evidence: []ConnEvent{},
	}
	dg.Observations = append(dg.Observations, "运行模式 "+d.Mode+"，检测到 "+itoa(d.WanCount)+" 个 WAN 出口")
	dg.Observations = append(dg.Observations, "采集器状态 "+state+"（"+orUnknown(note)+"）")
	for _, r := range d.Reasons {
		dg.Unknowns = append(dg.Unknowns, r)
	}
	dg.Unknowns = append(dg.Unknowns,
		"端侧进程名不属于本插件能力范围", "HTTPS 页面内容不可见",
		"短连接不可捕获，捕获率受采集频率限制")

	store := SharedStore(d.PartReady)
	rows, _ := store.Read(time.Now().Unix()-3600, 0)
	total := float64(0)
	matched := []ConnEvent{}
	for _, e := range rows {
		total += float64(e.Down+e.Up) / 1048576
		if target == "" || strings.Contains(e.Host, target) || strings.Contains(e.DIP, target) {
			matched = append(matched, e)
		}
	}
	if len(matched) > 50 {
		matched = matched[:50]
	}
	dg.Evidence = matched
	if len(rows) == 0 {
		dg.Unknowns = append(dg.Unknowns, "最近 1 小时无连接事件，无法判定流量分布")
		dg.Status = "unknown"
		dg.Summary = "证据不足，无法给出结论"
		return dg
	}
	dg.Observations = append(dg.Observations, "最近 1 小时 "+itoa(len(rows))+" 条连接事件，合计 "+ffmt(total)+" MB")
	if target != "" {
		dg.Observations = append(dg.Observations, "命中目标 "+target+" 的证据 "+itoa(len(matched))+" 条")
	}
	// 结论纪律：优先排除非带宽因素，只有明确本地竞争才「建议调控」。
	if !d.CheckOn("api") {
		dg.Hypotheses = append(dg.Hypotheses, "代理/分流状态不可观测，问题可能在代理侧而非本地带宽")
		dg.Recommendation = append(dg.Recommendation, "先确认 OpenClash 与 external-controller 状态，不建议调整流量分配")
	} else if !d.CheckOn("dns") {
		dg.Hypotheses = append(dg.Hypotheses, "本地 DNS 解析过程无实测记录，解析异常可能被误判为网速慢")
		dg.Recommendation = append(dg.Recommendation, "排查 DNS 配置，不建议调整流量分配")
	} else {
		dg.Recommendation = append(dg.Recommendation, "当前证据未指向本地带宽竞争，不建议调整流量分配")
	}
	if scope == "control" || phase == "deep" {
		dg.Unknowns = append(dg.Unknowns, "本诊断只给建议、不直接应用策略；如需调控请走 net_qos_preview 干跑 + 用户确认 + net_qos_apply")
	}
	return dg
}

// CheckOn 返回某项检测是否可用，供诊断编排复用同一份检测结论。
func (d DetectResult) CheckOn(id string) bool {
	for _, c := range d.Checks {
		if c.ID == id {
			return c.On
		}
	}
	return false
}

func itoa(n int) string { return strconvFormatInt(int64(n)) }

func ffmt(f float64) string { return strconvFormatFloat(f) }
