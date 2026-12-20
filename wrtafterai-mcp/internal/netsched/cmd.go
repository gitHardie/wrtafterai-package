package netsched

import (
	"context"
	"encoding/json"
	"os"
)

// Cmd 是 `wrtafterai-mcp netsched <cmd> [json-args]` 的入口。
// 输出恒为单行 JSON（含 {success:false,error:...}），供 rpcd ucode 用 json() 解析后透传。
func Cmd(args []string) {
	if len(args) == 0 {
		emit(map[string]any{"success": false, "error": "缺少 netsched 子命令"})
		return
	}
	ctx := context.Background()
	c, err := Load(ctx)
	if err != nil {
		emit(map[string]any{"success": false, "error": "配置读取失败：" + err.Error()})
		return
	}
	cmd := args[0]
	arg := "{}"
	if len(args) > 1 {
		arg = args[1]
	}
	var in map[string]any
	if e := json.Unmarshal([]byte(arg), &in); e != nil {
		emit(map[string]any{"success": false, "error": "参数不是合法 JSON：" + e.Error()})
		return
	}
	str := func(k string) string {
		if v, ok := in[k]; ok {
			return toString(v)
		}
		return ""
	}
	obj := func(k string) map[string]any {
		if v, ok := in[k].(map[string]any); ok {
			return v
		}
		return map[string]any{}
	}
	i := func(k string, d int) int {
		if v, ok := in[k]; ok {
			n := int(toFloat(v))
			if n > 0 {
				return n
			}
		}
		return d
	}

	switch cmd {
	case "detect":
		if i("fresh", 0) > 0 {
			emit(DetectFresh(ctx, c))
		} else {
			emit(DetectCached(ctx, c))
		}
	case "status":
		emit(Status(ctx, c))
	case "flow_view":
		emit(FlowView(ctx, c, str("range")))
	case "query":
		emit(Query(ctx, c, obj("filters"), i("page", 1), i("size", 50)))
	case "ai_context":
		emit(AIContext(ctx, c, str("event_id"), str("target")))
	case "config_get":
		r := c.Public(ReadSecret(ctx, c) != "")
		r["success"] = true
		emit(r)
	case "config_set":
		patch := obj("patch")
		secret := toString(patch["secret"])
		delete(patch, "secret")
		emit(ConfigSet(ctx, c, str("token"), patch, secret))
	case "wizard_apply":
		emit(WizardApply(ctx, c, str("token"), obj("payload")))
	case "ip_limit_status":
		emit(ipLimitStatus(ctx))
	case "ip_limit_preview":
		emit(ipLimitPreview(ctx, ipLimitInput{
			IP: str("ip"), UpMbps: i("up_mbps", 0), DownMbps: i("down_mbps", 0),
			Mode: str("mode"), TTL: i("ttl", 0),
		}))
	case "ip_limit_apply":
		emit(ipLimitApply(ctx, ipLimitInput{
			IP: str("ip"), UpMbps: i("up_mbps", 0), DownMbps: i("down_mbps", 0),
			Mode: str("mode"), TTL: i("ttl", 0), Token: str("token"),
		}))
	case "ip_limit_revoke":
		emit(ipLimitRevoke(ctx, str("ip"), str("token")))
	case "qos_status":
		emit(qosStatus(ctx))
	case "qos_preview":
		emit(qosPreview(ctx, qosInput{
			Interface: str("interface"), UpMbps: i("up_mbps", 0), DownMbps: i("down_mbps", 0),
		}))
	case "qos_apply":
		emit(qosApply(ctx, qosInput{
			Interface: str("interface"), UpMbps: i("up_mbps", 0), DownMbps: i("down_mbps", 0), Token: str("token"),
		}))
	case "qos_rollback":
		emit(qosRollback(ctx, qosRollbackInput{Backup: str("backup"), Token: str("token")}))
	default:
		emit(map[string]any{"success": false, "error": "未知 netsched 子命令：" + cmd})
	}
}

func emit(v any) {
	enc := json.NewEncoder(os.Stdout)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}
