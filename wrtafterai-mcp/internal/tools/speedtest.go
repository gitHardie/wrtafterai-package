// speedtest 域：router.speed_test —— speedtest-cli 或固件内置的 iperf3 实测。
package tools

import (
	"context"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/gitHardie/wrtafterai-mcp/internal/backend"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

type speedTestOutput struct {
	Tool         string  `json:"tool,omitempty"` // speedtest-cli / iperf3 / 空
	Server       string  `json:"server,omitempty"`
	PingMs       float64 `json:"ping_ms,omitempty"`
	DownloadMbps float64 `json:"download_mbps,omitempty"`
	UploadMbps   float64 `json:"upload_mbps,omitempty"`
	Raw          string  `json:"raw,omitempty"`
	Note         string  `json:"note,omitempty"`
}

type speedTestInput struct {
	Server string `json:"server,omitempty" jsonschema:"optional iperf3 server host[:port]; when set, runs an active iperf3 test instead of speedtest-cli"`
}

// iperfServerRE 仅接受主机名/IP 与可选端口，拒绝空格和 shell 元字符。
var iperfServerRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:\-]{0,126}$`)

// 固件内置 iperf3 但未内置 speedtest-cli；传入 server 时可直接实测。
// 未提供 server 时行为与旧版一致：有 speedtest-cli 就跑，否则给指引。
func speedTestHandler(ctx context.Context, req *mcp.CallToolRequest, in speedTestInput) (*mcp.CallToolResult, speedTestOutput, error) {
	var out speedTestOutput

	stCLI, _ := lookPath("speedtest-cli")
	iperf, _ := lookPath("iperf3")

	if in.Server != "" {
		if !iperfServerRE.MatchString(in.Server) {
			return nil, out, &simpleError{"server 仅允许主机名/IP 与可选端口，例如 192.168.1.10 或 192.168.1.10:5201"}
		}
		if iperf == "" {
			return nil, out, &simpleError{"已指定 server 但未找到 iperf3，无法执行测速"}
		}
		out.Tool = "iperf3"
		out.Server = in.Server
		raw, err := backend.Run(ctx, 40*time.Second, iperf, "-c", in.Server, "-J", "-t", "3")
		if err != nil {
			return nil, out, &simpleError{"iperf3 测速失败（确认目标已运行 iperf3 -s 且网络可达）: " + briefErr(err)}
		}
		dl, ul, ok := parseIperf3JSON(raw)
		if !ok {
			out.Note = "iperf3 输出解析失败，返回原文截断"
			out.Raw = truncateLines(raw, 40)
			return nil, out, nil
		}
		out.DownloadMbps = dl
		out.UploadMbps = ul
		return nil, out, nil
	}

	switch {
	case stCLI != "":
		out.Tool = "speedtest-cli"
		raw, err := backend.Run(ctx, 60*time.Second, "speedtest-cli", "--simple")
		if err != nil {
			return nil, out, &simpleError{"speedtest-cli 执行失败（外网测速可能被墙或超时）: " + briefErr(err)}
		}
		out.Raw = strings.TrimSpace(raw)
		for _, line := range strings.Split(out.Raw, "\n") {
			f := strings.Fields(line)
			if len(f) < 2 {
				continue
			}
			v, err := strconv.ParseFloat(f[1], 64)
			if err != nil {
				continue
			}
			switch strings.ToLower(strings.TrimSuffix(f[0], ":")) {
			case "ping":
				out.PingMs = v
			case "download":
				out.DownloadMbps = v
			case "upload":
				out.UploadMbps = v
			}
		}
	case iperf != "":
		out.Note = "固件已内置 iperf3（未内置 speedtest-cli）；传入 server 参数即可实测，例如 {\"server\":\"192.168.1.10\"}，目标需运行 iperf3 -s"
	default:
		out.Note = "测速工具未安装，建议安装 speedtest-cli 或 iperf3 后重试"
	}
	return nil, out, nil
}

// parseIperf3JSON 从 `iperf3 -c <host> -J` 的 end 摘要读取 Mbps。
// 客户端接收速率对应下载，发送速率对应上传；bits_per_second / 1e6 = Mbps。
func parseIperf3JSON(raw string) (downloadMbps, uploadMbps float64, ok bool) {
	var doc struct {
		End struct {
			SumReceived struct {
				BitsPerSecond float64 `json:"bits_per_second"`
			} `json:"sum_received"`
			SumSent struct {
				BitsPerSecond float64 `json:"bits_per_second"`
			} `json:"sum_sent"`
		} `json:"end"`
	}
	if err := json.Unmarshal([]byte(raw), &doc); err != nil {
		return 0, 0, false
	}
	if doc.End.SumReceived.BitsPerSecond <= 0 && doc.End.SumSent.BitsPerSecond <= 0 {
		return 0, 0, false
	}
	return doc.End.SumReceived.BitsPerSecond / 1e6, doc.End.SumSent.BitsPerSecond / 1e6, true
}

// RegisterSpeedtest 注册 speedtest 域工具。
func RegisterSpeedtest(s *mcp.Server) {
	mcp.AddTool(s, &mcp.Tool{
		Name:        "router.speed_test",
		Description: "Run an internet/LAN speed test via speedtest-cli if installed, or via the built-in iperf3 when a server is given (server: host[:port], target must run iperf3 -s). Returns guidance when neither is available.",
	}, speedTestHandler)
}
