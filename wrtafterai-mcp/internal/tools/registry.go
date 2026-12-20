// Package tools：MCP 工具集。每个域文件提供 Register<Something>(s *mcp.Server)。
// 权限模型：readonly 工具所有 token 可用；write 工具仅 write token（Guard 拦截）。
package tools

import (
	"github.com/gitHardie/wrtafterai-mcp/internal/audit"
	"github.com/gitHardie/wrtafterai-mcp/internal/policy"
	"github.com/modelcontextprotocol/go-sdk/mcp"
)

// Deps 工具共享依赖。
type Deps struct {
	Audit *audit.Logger
	Guard *Guard
}

// RegisterAll 注册全部工具域（新增域在此追加一行）。
// M0 只读域：system / network / devices / traffic / logs / speedtest。
// 批2 只读域：resources / diagnostics / services / configview。
// 批3：disk / logtools（只读增强） + write（受控写）。
// 网络调度只读域（V0.1）：diagnose / paths / flow_view / events。
// 网络调度受控写域（V0.2）：net_qos_preview / apply / rollback（走 Guard）。
// 批4：dockerapps（Docker 管理 + 一句话部署，含 watchdog 事务回滚）。
func RegisterAll(s *mcp.Server, d *Deps) {
	RegisterSystem(s)
	RegisterNetwork(s)
	RegisterDevices(s)
	RegisterTraffic(s)
	RegisterLogs(s)
	RegisterSpeedtest(s)
	RegisterResources(s)
	RegisterDiagnostics(s)
	RegisterServices(s)
	RegisterConfigView(s)
	RegisterNetsched(s)

	g := d.Guard
	if g == nil {
		g = &Guard{Pol: policy.New(nil), Audit: d.Audit}
	}
	RegisterDisk(s, g)
	RegisterLogTools(s, g)
	RegisterWriteTools(s, g)
	RegisterNetQoS(s, g)
	RegisterDockerApps(s, g)
}
