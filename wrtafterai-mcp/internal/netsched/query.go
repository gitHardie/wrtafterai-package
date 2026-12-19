package netsched

import (
	"context"
	"sort"
	"strings"
	"time"
)

// Filters 对应前端 10 项筛选；取值集合由 wans[] + 语义类别动态生成，不硬编码出口。
type Filters struct {
	Dev, Path, Q, Link, Conf, Sort, Egress, Gran string
	Since, Until                                 int64
	DP, MinDown                                  float64
	Odd                                          bool
	TopN                                         int
}

func parseFilters(m map[string]any) Filters {
	s := func(k string) string {
		if v, ok := m[k]; ok && v != nil {
			return strings.TrimSpace(toString(v))
		}
		return ""
	}
	n := func(k string) float64 { return toFloat(m[k]) }
	b := func(k string) bool {
		v := s(k)
		return v == "1" || v == "true" || v == "on"
	}
	f := Filters{
		Dev: s("dev"), Path: s("path"), Q: strings.ToLower(s("q")),
		Link: s("link"), Conf: s("conf"), Sort: s("sort"), Egress: s("egress"),
		Gran: s("gran"), Since: int64(n("since")), Until: int64(n("until")),
		DP: n("dp"), MinDown: n("min_down"), Odd: b("odd"), TopN: int(n("top_n")),
	}
	if f.TopN <= 0 || f.TopN > 50 {
		f.TopN = 10
	}
	return f
}

func toString(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return trimFloat(x)
	case bool:
		if x {
			return "1"
		}
		return "0"
	default:
		return ""
	}
}

func toFloat(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case int:
		return float64(x)
	case int64:
		return float64(x)
	case string:
		var n float64
		_, _ = fmtSscanf(x, &n)
		return n
	}
	return 0
}

func trimFloat(f float64) string {
	if f == float64(int64(f)) {
		return strconvFormatInt(int64(f))
	}
	return strconvFormatFloat(f)
}

func matchFilters(e ConnEvent, f Filters) bool {
	if f.Dev != "" && e.Dev != f.Dev && e.DevIP != f.Dev {
		return false
	}
	if f.Path != "" {
		if strings.HasPrefix(f.Path, "wan:") {
			if e.Egress != strings.TrimPrefix(f.Path, "wan:") {
				return false
			}
		} else if e.Path != f.Path {
			return false
		}
	}
	if f.Egress != "" && e.Egress != f.Egress {
		return false
	}
	if f.Link != "" && e.Link != f.Link {
		return false
	}
	if f.Conf != "" && e.Conf != f.Conf {
		return false
	}
	if f.DP > 0 && float64(e.DP) != f.DP {
		return false
	}
	if f.MinDown > 0 && float64(e.Down) < f.MinDown*1024*1024 {
		return false
	}
	if f.Since > 0 && e.Ts < f.Since {
		return false
	}
	if f.Until > 0 && e.Ts > f.Until {
		return false
	}
	if f.Q != "" {
		hay := strings.ToLower(strings.Join([]string{e.Host, e.DIP, e.Rule, e.RulePay, e.Egress, strings.Join(e.Chains, " ")}, " "))
		if !strings.Contains(hay, f.Q) {
			return false
		}
	}
	if f.Odd && !(e.Conf == "unknown" || e.Path == "unknown" || e.FakeIP || e.Down > 10*1024*1024) {
		return false
	}
	return true
}

type TrendPoint struct {
	Bucket string  `json:"bucket"`
	DownMB float64 `json:"down_mb"`
	UpMB   float64 `json:"up_mb"`
	Count  int     `json:"count"`
}

type Bar struct {
	Name  string  `json:"name"`
	Value float64 `json:"value"`
	Count int     `json:"count"`
}

type Aggregates struct {
	Trend  []TrendPoint `json:"trend"`
	ByDev  []Bar        `json:"by_dev"`
	ByPath []Bar        `json:"by_path"`
}

// aggregate 的结果同时给表格与三张图，不允许「图表一套数据、表格另一套」。
func aggregate(rows []ConnEvent, f Filters, wans []Wan) Aggregates {
	a := Aggregates{Trend: []TrendPoint{}, ByDev: []Bar{}, ByPath: []Bar{}}
	bucketSec := int64(3600)
	if f.Gran == "10min" {
		bucketSec = 600
	}
	trend := map[int64]*TrendPoint{}
	dev := map[string]*Bar{}
	path := map[string]*Bar{}
	for _, e := range rows {
		b := e.Ts / bucketSec * bucketSec
		p, ok := trend[b]
		if !ok {
			p = &TrendPoint{Bucket: time.Unix(b, 0).Format("2006-01-02 15:04")}
			trend[b] = p
		}
		p.DownMB += float64(e.Down) / 1048576
		p.UpMB += float64(e.Up) / 1048576
		p.Count++
		name := e.Dev
		if name == "" {
			name = e.DevIP
		}
		if name == "" {
			name = "未知设备"
		}
		d, ok := dev[name]
		if !ok {
			d = &Bar{Name: name}
			dev[name] = d
		}
		d.Value += float64(e.Down+e.Up) / 1048576
		d.Count++
		k := pathKey(e)
		pv, ok := path[k]
		if !ok {
			pv = &Bar{Name: k}
			path[k] = pv
		}
		pv.Value += float64(e.Down+e.Up) / 1048576
		pv.Count++
	}
	for _, p := range trend {
		a.Trend = append(a.Trend, *p)
	}
	for _, d := range dev {
		a.ByDev = append(a.ByDev, *d)
	}
	for _, p := range path {
		a.ByPath = append(a.ByPath, *p)
	}
	sort.Slice(a.Trend, func(i, j int) bool { return a.Trend[i].Bucket < a.Trend[j].Bucket })
	sort.Slice(a.ByDev, func(i, j int) bool { return a.ByDev[i].Value > a.ByDev[j].Value })
	sort.Slice(a.ByPath, func(i, j int) bool { return a.ByPath[i].Value > a.ByPath[j].Value })
	topN := f.TopN
	if topN <= 0 || topN > 50 {
		topN = 10
	}
	if len(a.ByDev) > topN {
		a.ByDev = a.ByDev[:topN]
	}
	// 出口多时图取 Top N + 其他出口聚合；筛选仍覆盖全量。
	if len(a.ByPath) > 8 {
		rest := Bar{Name: "其他出口"}
		for _, p := range a.ByPath[8:] {
			rest.Value += p.Value
			rest.Count += p.Count
		}
		a.ByPath = append(a.ByPath[:8], rest)
	}
	return a
}

func pathKey(e ConnEvent) string {
	switch e.Path {
	case "openclash":
		return "OpenClash"
	case "direct":
		return "直连"
	case "wan":
		if e.Egress != "" {
			return e.Egress
		}
		return "出口未知"
	default:
		return "未知"
	}
}

// Query 完成筛选、排序、分页与三张图的聚合，一次返回。
func Query(ctx context.Context, c Config, filters map[string]any, page, size int) map[string]any {
	f := parseFilters(filters)
	store := SharedStore(PartReady(ctx))
	all, err := store.Read(f.Since, f.Until)
	if err != nil {
		return map[string]any{"success": false, "error": "日志读取失败：" + err.Error()}
	}
	rows := make([]ConnEvent, 0, len(all))
	for _, e := range all {
		if matchFilters(e, f) {
			rows = append(rows, e)
		}
	}
	switch f.Sort {
	case "down_asc":
		sort.Slice(rows, func(i, j int) bool { return rows[i].Down < rows[j].Down })
	case "time_asc":
		sort.Slice(rows, func(i, j int) bool { return rows[i].Ts < rows[j].Ts })
	default: // time_desc
		sort.Slice(rows, func(i, j int) bool { return rows[i].Ts > rows[j].Ts })
	}
	total := len(rows)
	start := (page - 1) * size
	if start > total {
		start = total
	}
	end := start + size
	if end > total {
		end = total
	}
	pageRows := rows[start:end]
	if c.Mask {
		pageRows = maskRows(pageRows)
	}
	d := DetectCached(ctx, c)
	return map[string]any{
		"success": true, "rows": pageRows, "total": total,
		"page": page, "size": size, "has_more": end < total,
		"aggregates": aggregate(rows, f, d.Wans),
		"wans":       d.Wans, "mode": d.Mode,
		"note": "捕获率受采集频率限制，不构成完整流量审计",
	}
}

func maskRows(rows []ConnEvent) []ConnEvent {
	out := append([]ConnEvent(nil), rows...)
	for i := range out {
		out[i].Host = maskHost(out[i].Host)
		out[i].DIP = maskIP(out[i].DIP)
	}
	return out
}

func maskHost(h string) string {
	parts := strings.Split(h, ".")
	if len(parts) < 2 || h == "" {
		return h
	}
	return "***." + strings.Join(parts[len(parts)-2:], ".")
}

func maskIP(ip string) string {
	parts := strings.Split(ip, ".")
	if len(parts) != 4 {
		return ip
	}
	return parts[0] + "." + parts[1] + ".*.*"
}
