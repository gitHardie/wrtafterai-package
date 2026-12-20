---
name: wrtafterai-router
description: 通过 MCP 访问 WrtAfterAI 路由器，查询状态、WiFi/设备/流量/日志，并在用户明确要求时做常用管理（服务、网络、WiFi、静态租约、端口转发、DNS、主机名、UCI 白名单、磁盘挂载、Docker 管理与一句话部署应用）。当用户询问家里网络、路由器状态、设备在线情况、网速、故障排查，或要求改配置/重启服务/管理设备时使用。
---

# WrtAfterAI 路由器助手

让本地 Agent 通过 MCP 读写家里路由器的状态与配置。当前提供 **55 个工具：35 个只读 + 20 个受控写**。写操作采用白名单、干跑预览、二次确认、自动备份与审计日志，不提供任意 shell。

## 连接前提

1. 路由器已启用 `wrtafterai-mcp` 服务，默认接入地址 `http://wrt.afterai:8443/mcp`。
2. 已在路由器 LuCI「系统 → 管理权 → MCP 授权」生成 token，并在本地 Agent 平台的 MCP 配置中填入
   `Authorization: Bearer <token>`。面板生成时**默认读写**；仅查询场景可手动选「只读」。
3. 不要在提示词、回复或日志中回显完整 token。

## 何时使用

| 用户问题 / 请求 | 首选工具 |
| --- | --- |
| 路由器怎么样 / 家里网络正常吗 | `router.system_info` |
| WiFi 谁连着 / 信号如何 | `router.wireless_clients` |
| 有哪些设备在线 | `router.connected_devices` |
| 某设备流量用了多少 | `router.traffic_by_device` |
| 当前网速 / 接口速率 | `router.realtime_traffic`、`router.speed_test` |
| 上不了网 / WAN 状态 | `router.wan_status`、`router.public_ip`、`router.ping` |
| DNS 解析异常 | `router.dns_resolve`、`router.dns_config`、`router.log_search` |
| 日志报错 / 某服务频繁失败 | `router.log_search`、`router.log_stats`、`router.system_log` |
| 硬盘 / SMART / 挂载点 | `router.disk_list`、`router.disk_smart` |
| 容器状态 / Docker 数据目录 | `router.docker_containers`、`router.docker_status` |
| **装个 NAS 存照片 / 一句话部署应用** | `router.docker_app_catalog` → `router.docker_deploy_app`（干跑 + 确认） |
| **启停 / 重启容器** | `router.docker_container_action` |
| 查看某项配置 | `router.get_config`、`router.wireless_config` |
| **重启服务 / 重启网络** | `router.service_control`、`router.restart_network` |
| **开关 WiFi** | `router.wifi_control` |
| **加/删静态租约** | `router.set_static_lease`、`router.remove_static_lease` |
| **拉黑/解封设备** | `router.block_device`、`router.unblock_device` |
| **端口转发** | `router.add_port_forward`、`router.remove_port_forward` |
| **改 DNS / 主机名 / 白名单配置** | `router.set_dns_server`、`router.set_hostname`、`router.set_config` |
| **挂载/卸载硬盘** | `router.disk_mount`、`router.disk_unmount` |
| **回滚配置** | `router.config_rollback` |
| **网速慢 / 某网站卡 / 谁在占带宽** | `router.system_info` → `router.net_diagnose` → `router.net_paths` |
| **某台设备访问过什么 / 有没有异常外联** | `router.net_events`（带设备、时间范围、关键字）→ `router.net_diagnose` |
| **现在流量走哪 / 给我看一下路径** | `router.net_flow_view` |
| **确认本地带宽被占、要调控** | `router.net_qos_preview`（干跑）→ 用户确认 → `router.net_qos_apply` → `router.net_qos_rollback`（如需回退） |

完整工具清单、参数与示例见 `references/tools.md`。

## 调用规范

- **先总览再细化**：泛问先用 `router.system_info`，再按结果决定是否查接口、日志或诊断。
- **诊断按顺序**：`wan_status` → `public_ip`（判断 NAT/CGNAT）→ `dns_resolve` → `ping` → `routes`。
- **注意依赖**：`traffic_by_device` 需要 nlbwmon；`speed_test` 需要 speedtest-cli；
  `disk_smart` 需要 smartmontools；`docker_containers` 在未装 Docker 时返回提示。遇到这些结果不要当成故障。
- **只报事实**：工具返回 `note` 字段说明降级原因时，如实转述，不要推断未返回的数据。
- **中文回复**，先给结论再给关键数据；IP、MAC、时间保留原样。

### 写操作必须两段式

1. **第一段（干跑）**：调用写工具时不带 `confirm`，返回 `change_id` 和 `summary`。
2. **向用户复述** `summary`，确认这正是用户要做的变更。
3. **第二段（执行）**：带第一次返回的 `change_id` 并设置 `confirm=true` 再次调用。
   - `change_id` 有效期 5 分钟，只能使用一次。
   - 第二次调用的参数以预览时保存的内容为准，不要自行改写。
   - 如果用户没有明确要求修改，绝不进入第二段。

### 带宽调控（QoS）纪律

只有 `router.net_diagnose` 确认存在**真实本地带宽竞争**、且能定位到接口与方向时，才进入调控流程：

1. `router.net_qos_preview` 干跑：它会检查固件依赖（tc / sqm / cake）、是否与用户自装 SQM/QoSify 冲突、接口是否为真实 WAN 出口。返回的 `supported=false` 或 `reasons` 必须原样转述给用户，**不支持就不要 apply**。
2. 向用户复述 `plan`（影响范围、限速值、受保护的管理通道）并确认，再走 `router.net_qos_apply` 的两段式确认。
3. 应用后对比优化前后指标；效果不佳或异常时用 `router.net_qos_rollback` 回退。
4. **代理节点慢、DNS 异常、Wi-Fi 重传、服务端限流都不是本地带宽问题**，不得用 QoS 处理。详见 `references/network-diagnosis.md` 与 `references/network-traffic-control.md`。

## 安全约束

- 所有写工具都在服务端做 token 级别校验：只读 token 调用写工具会被拒绝；写 token 仍受白名单与二次确认约束。
- `router.set_config` 只能改白名单字段（主机名、时区、WiFi 基础参数、DNS 等），不能改密码/密钥，也不提供任意 uci/shell。
- 修改 UCI 配置前服务端会自动备份 `/etc/config/<pkg>`；需要恢复时用 `router.config_rollback`。
- `router.get_config` 和 `router.wireless_config` 已对 password/key/psk/secret/token 脱敏；若返回中仍有疑似凭据，不要复述。
- token 只用于 MCP 连接，不要写进日志、文件或回复。
- 详细安全模型见 `references/security.md`。

## 连接失败排查

1. 确认 LuCI「MCP 授权」tab 状态卡片显示"运行中"且健康检查为 OK。
2. 确认 token 未过期/未被吊销，读写操作需要 write 级别。
3. 确认 `wrt.afterai` 能解析到路由器 LAN IP；不能在 Agent 所在机器上直接换用 LAN IP。
4. 通过 Tailscale 在外网使用时，先确认 tailnet 已连通且批准了出口节点。
