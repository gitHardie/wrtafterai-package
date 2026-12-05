# Coze 接入说明

Coze 通过「MCP 服务」类型接入本路由器。

## 步骤

1. 在路由器 LuCI「系统 → 管理权 → MCP 授权」生成 token（默认读写；仅查询可改为只读）。
2. 在 Coze 工作空间进入「资源库 → MCP 服务 → 新建」，选择 HTTP / Streamable HTTP 类型。
3. 填写：
   - 服务地址：`http://wrt.afterai:8443/mcp`
   - 认证方式：Header
   - Header 名：`Authorization`
   - Header 值：`Bearer <你的 token>`
4. 保存后在 Bot 中挂载该 MCP 服务，即可调用 `router.*` 工具。

## 注意

- Coze 云端无法解析局域网域名 `wrt.afterai`。若 Agent 运行在公网侧，需要通过 Tailscale
  或内网穿透让 Coze 能访问到路由器，并使用可达的地址替换上述域名。
- token 不要写进 Bot 的提示词或公开工作流。
- 当前 44 个工具中 15 个为受控写工具。写操作需要 write token，且必须经「干跑 → 确认」两步；只读 token 会被服务端拒绝。
