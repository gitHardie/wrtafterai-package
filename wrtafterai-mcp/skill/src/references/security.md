# 安全模型

## token 权限

| 级别 | 能力 |
| --- | --- |
| `readonly` | 35 个只读工具。查询、监控、诊断、日志分析、SMART 读取 |
| `write` | 只读 + 20 个受控写工具。仍需白名单、干跑预览、二次确认和审计（含 V0.2 的 QoS 调控三件套） |

LuCI 生成密钥时**默认 write**；仅查询场景可手动选 readonly。固件**不预置任何密钥**，也不在
`/root/wrtafterai-mcp-token.txt` 保存密钥。完整值只在生成时显示一次，列表只显示脱敏值（前 6 + 后 6）。

建议按用途分别生成 token：日常查询一个 readonly，管理 Skill 一个 write，便于单独吊销。

## token 获取与管理

1. 路由器 LuCI → 系统 → 管理权 → MCP 授权。
2. 点击「生成密钥」，按需调整权限级别，立即复制到 Agent 平台的 MCP 配置。
3. 列表只显示脱敏值，丢失后直接吊销并重新生成。
4. 新增/吊销后服务端收到 `SIGHUP`，立即生效，无需重启服务。

## 工具侧保护

- **服务端强制 ACL**：写工具在调用前检查 token 级别；readonly token 调用写工具直接拒绝并写审计。
- **白名单**：`router.set_config` 只能改指定包/字段，密码、密钥、token 类字段不可写。
- **两段式确认**：写工具第一次只返回 `change_id` 与摘要；第二次带 `confirm=true` 才执行。
- **自动备份**：UCI 写入前备份 `/etc/config/<pkg>` 到 `/etc/wrtafterai/backup/<timestamp>/`。
- **脱敏**：`router.get_config` 对 password/key/psk/secret/token 选项替换为 `***`；`router.wireless_config` 对 WiFi 密码脱敏。
- **限速**：连续 5 次认证失败锁定来源 IP 15 分钟。
- **审计**：认证失败、工具调用（含拒绝与错误）写入 `/tmp/wrtafterai-mcp/audit.jsonl`。
- **无任意命令执行**：不提供 shell、任意 uci 命令、reboot、格式化或 apk 增删工具。

## Agent 侧纪律

- 不要将 token 写进 skill 文件、提示词、日志、代码仓库或对话回复。
- 工具返回结果若含疑似凭据，不要复述。
- 执行写工具前，必须把 `summary` 复述给用户并获得确认；用户没要求修改时不要进入确认阶段。
- 若 Agent 运行在公网侧，不要使用明文 HTTP 跨越不可信网络；先用 Tailscale 建立加密通道，
  再通过 tailnet 内的地址访问 MCP。
- 服务默认监听 `0.0.0.0:8443` 且 TLS 关闭，定位是**可信内网 / Tailscale 隧道**使用。

## 泄露处理

1. 在 LuCI「MCP 授权」tab 吊销对应密钥。
2. 重新生成密钥并更新 Agent 平台配置。
3. 检查审计日志中是否有异常来源 IP 或非预期的写工具调用。
