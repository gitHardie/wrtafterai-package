package netsched

// ConnEvent 是落盘与查询共用的唯一证据单元（字段字典见开发文档附录 A）。
// 拿不到就留空 / 标 unknown，禁止填推测值。
type ConnEvent struct {
	Ts       int64    `json:"ts"`
	Ms       int      `json:"ms,omitempty"`
	ID       string   `json:"id"`
	Dev      string   `json:"dev"`
	DevIP    string   `json:"dev_ip"`
	Link     string   `json:"link"`
	Iface    string   `json:"iface"`
	SP       int      `json:"sp"`
	Host     string   `json:"host"`
	HostSrc  string   `json:"host_src"`
	DIP      string   `json:"dip"`
	DP       int      `json:"dp"`
	FakeIP   bool     `json:"fake_ip"`
	Rule     string   `json:"rule"`
	RulePay  string   `json:"rule_payload"`
	Chains   []string `json:"chains,omitempty"`
	Path     string   `json:"path"`
	Egress   string   `json:"egress"`
	Up       int64    `json:"up"`
	Down     int64    `json:"down"`
	Start    int64    `json:"start"`
	End      int64    `json:"end"`
	Closed   bool     `json:"closed"`
	Conf     string   `json:"conf"`
	Src      string   `json:"src"`
	Unknowns []string `json:"unknowns,omitempty"`
}

func addUnknown(e *ConnEvent, s string) {
	for _, u := range e.Unknowns {
		if u == s {
			return
		}
	}
	e.Unknowns = append(e.Unknowns, s)
}

// Confidence 按开发文档 7.4 的四档规则判定。
func Confidence(e *ConnEvent) string {
	if e.Host != "" && (e.HostSrc == "sniffer" || e.HostSrc == "metadata.host") && (e.Rule != "" || len(e.Chains) > 0) {
		return "high"
	}
	if (e.DIP != "" && !e.FakeIP) || e.Rule != "" || e.Host != "" && (e.HostSrc == "dns_query" || e.HostSrc == "dnslog" || e.HostSrc == "reverse") {
		return "medium"
	}
	if e.DIP != "" || e.DP != 0 {
		return "low"
	}
	return "unknown"
}
