# WrtAfterAI MCP 配套 Skill（多平台通用包）

本包让本地 Agent 平台通过 MCP 读写 WrtAfterAI 路由器的状态与配置。适用于 WorkBuddy、Claude Code、Coze 及任意支持 Streamable HTTP MCP 的客户端。

## 三步接入

1. **取 token**：路由器 LuCI → 系统 → 管理权 → MCP 授权 → 生成密钥（默认读写；仅查询可选「只读」）。
2. **填配置**：把 `config/` 下对应平台的配置片段复制到本地，将 `REPLACE_WITH_TOKEN` 换成上一步的密钥。
3. **装 skill**：把本包解压后，将整个 `wrtafterai-router` 目录作为 skill 安装到你的 Agent 平台；
   WorkBuddy 放到 `~/.workbuddy/skills/`，Claude Code 放到 `.claude/skills/`。

## 包内容

```
wrtafterai-router/
├── SKILL.md                  # skill 主指令（何时用、怎么用、写操作确认纪律）
├── config/
│   ├── workbuddy.json        # WorkBuddy MCP 配置片段
│   ├── claude-code.mcp.json  # Claude Code .mcp.json
│   ├── coze.md               # Coze 接入说明
│   └── generic.json          # 通用 MCP 客户端配置
├── references/
│   ├── tools.md              # 44 个工具完整清单、参数与示例
│   └── security.md           # token 权限、受控写与安全说明
└── scripts/
    └── configure.sh          # 交互式生成配置片段
```

## 接入地址

默认 `http://wrt.afterai:8443/mcp`（局域网域名，由路由器 dnsmasq 解析）。
若修改了域名或端口，以 LuCI「MCP 授权」tab 状态卡片显示的接入地址为准。

## 版本

与固件内 `wrtafterai-mcp` 包版本一致（当前 0.2.0）。升级固件后建议回到该 tab 重新下载，确保 skill 工具清单与服务端同步。
