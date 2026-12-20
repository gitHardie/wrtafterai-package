# wrtafterai-mcp

跑在 **路由器本体** 上的 MCP（Model Context Protocol）Server：让 Coze / WorkBuddy 等任意 AI Agent 安全访问你的 WrtAfterAI 路由器——查连接数、IP、速度、接口、无线客户端，以及（受控的）配置操作。

## 快速开始（一键）

固件内置后**开箱即用**，首启自动完成：

1. 默认配置写入（`0.0.0.0:8443`，审计开启）
2. 局域网域名解析：`wrt.afterai` → 路由器 LAN IP
3. **不预置任何密钥**；在 LuCI「系统 → 管理权 → MCP 授权」按需生成

```sh
# 体检：确认一切就绪
wrtafterai-mcp doctor
```

## 接入 AI Agent

以 Coze / WorkBuddy 的 MCP 配置为例：

- URL：`http://wrt.afterai:8443/mcp`（局域网）或隧道地址（见下）
- 认证：`Authorization: Bearer <你的token>`
- 面板生成时**默认 write**；仅查询场景可手动选 readonly

## Token 管理

```sh
wrtafterai-mcp token list                  # 查看所有 token（密钥打码）
wrtafterai-mcp token list --json           # LuCI 后端使用的脱敏 JSON
wrtafterai-mcp token add alice readonly    # 指定名称创建只读 token
wrtafterai-mcp token add readonly          # 名称留空自动生成 agent_xxxxxxxx
wrtafterai-mcp token revoke alice          # 吊销
```

- 名称只能是字母、数字、下划线（UCI 节名限制），不能叫 `server`
- **readonly**：35 个只读工具（接口/WAN/无线/客户端/流量/DHCP/防火墙/日志/SMART/网络调度诊断）
- **write**：另含 20 个受控写工具（服务/网络/WiFi/租约/转发/DNS/主机名/UCI 白名单/磁盘挂载/QoS 调控），
  服务端强制白名单 + 干跑预览 + 二次确认 + 自动备份，不提供任意 shell
- 连续 5 次认证失败自动锁定 15 分钟；所有调用进审计日志
- 新增/吊销后会向运行中的服务发 `SIGHUP`，**立即生效，无需重启**

## 远程访问（Cloudflare Tunnel）

```sh
# 方式一：临时域名（trycloudflare.com，无需 CF 账号，重启失效）
wrtafterai-mcp tunnel quick

# 方式二：固定隧道（需 Cloudflare Zero Trust 账号，token 持久化）
wrtafterai-mcp tunnel set <CF_TUNNEL_TOKEN>
```

隧道启用后，Agent 用 `https://<你的隧道域名>/mcp` 从任何网络访问家里的路由器。

## 一键向导

```sh
wrtafterai-mcp setup --domain wrt.afterai
```

完成：server 段检查 → 域名解析 → 接入卡片打印（不生成 token）。

## 工具清单（55 个：35 只读 + 20 受控写）

**核心网络与设备**

| 工具 | 说明 |
| --- | --- |
| `router.system_info` | 主机/固件/内核/负载/内存/温度 |
| `router.network_interfaces` | 接口与 IP/网关/DNS/收发字节 |
| `router.wan_status` | WAN/IPv6 状态 |
| `router.wireless_clients` | 无线客户端（信号/速率） |
| `router.connected_devices` | 在线设备（DHCP+ARP 合并） |
| `router.connection_stats` | 连接跟踪统计（TCP/UDP/ICMP） |
| `router.realtime_traffic` | 实时接口速率 |
| `router.traffic_by_device` | 分设备流量（需 nlbwmon） |
| `router.dhcp_leases` | DHCP 租约 |
| `router.firewall_rules` | 防火墙摘要 |
| `router.system_log` | 最近系统日志 |
| `router.speed_test` | 测速（需 speedtest-cli，固件可选） |

**资源/日志/DNS/诊断/服务**

| 工具 | 说明 |
| --- | --- |
| `router.system_resources` | CPU 核数/频率、swap、1/5/15 负载、温度 |
| `router.disk_usage` | 分区用量、overlay 余量、外置盘 |
| `router.top_processes` | 进程 CPU/内存占用排行 |
| `router.kernel_log` | 内核日志（dmesg） |
| `router.public_ip` | WAN IP + 出口公网 IP（NAT/CGNAT 判断） |
| `router.dns_resolve` | DNS 解析记录查询（可指定上游） |
| `router.dns_config` | 当前上游 DNS 与自定义解析条目 |
| `router.routes` | IPv4/IPv6 路由表 |
| `router.ping` | 连通性诊断（丢包率/延迟） |
| `router.service_status` | 服务启用/运行状态 |
| `router.docker_containers` | Docker 容器状态（未安装优雅提示） |
| `router.docker_status` | dockerd、data_root 是否在独立分区、镜像/容器数与未完成事务 |
| `router.docker_app_catalog` | 一句话部署的白名单应用模板（newapi / filebrowser / photoprism） |
| `router.get_config` | uci 配置只读查询（敏感字段脱敏） |
| `router.wireless_config` | WiFi 配置（SSID/信道/加密，密码脱敏） |

**硬盘与日志分析（只读）**

| 工具 | 说明 |
| --- | --- |
| `router.disk_list` | 块设备、分区、文件系统与挂载点 |
| `router.disk_smart` | SMART 健康与设备信息（需 smartmontools） |
| `router.log_search` | 按关键字/级别/服务过滤系统日志 |
| `router.log_stats` | 日志级别统计与 Top 来源 |

**受控写工具（write token + 干跑 + 二次确认）**

`router.disk_mount` / `router.disk_unmount` / `router.service_control` / `router.restart_network` /
`router.wifi_control` / `router.set_static_lease` / `router.remove_static_lease` /
`router.block_device` / `router.unblock_device` / `router.add_port_forward` /
`router.remove_port_forward` / `router.set_dns_server` / `router.set_hostname` /
`router.set_config` / `router.config_rollback` / `router.docker_container_action` / `router.docker_deploy_app`

**一句话部署**：`router.docker_deploy_app` 传 `app=<目录 id>` 即可拉镜像、创建 LAN-only 容器、健康检查，
数据卷落在独立数据分区；失败自动删除新容器并恢复旧容器，watchdog 会对超时事务兜底回滚。
只接受目录内的模板，不接受任意镜像与任意 docker 参数；Docker 是编译依赖，不在运行时 apk 安装。

所有写工具第一次调用只返回 `change_id` 与摘要；第二次带 `confirm=true` 才执行，`change_id` 5 分钟有效且只用一次。
不提供任意 shell、任意 uci、reboot、格式化或 apk 增删。

**网络调度域（7 个）**：只读 4 个 —— `router.net_diagnose`（分阶段诊断，事实 / 假设 / 未知分层）、
`router.net_paths`（出口、路径与规则链语义，N 个 WAN 动态枚举）、
`router.net_flow_view`（动态流向数据）、`router.net_events`（回溯事件查询）；
受控写 3 个（V0.2）—— `router.net_qos_preview` / `router.net_qos_apply` / `router.net_qos_rollback`，
对真实 WAN 出口做 CAKE 带宽调控，走 dry-run + 二次确认 + 备份 + 回滚。
与 LuCI「网络 → 网络调度」共用同一份连接事件证据。

## 传输模式

- **HTTP（默认）**：`wrtafterai-mcp serve`，Streamable HTTP + Bearer 认证，供局域网/隧道接入
  （`--http` 作为兼容别名仍可使用，但无实际作用）
- **stdio**：`wrtafterai-mcp serve --stdio`，本机 CLI Agent 场景

## LuCI 管理入口

固件中启用本包后，进入 **系统 → 管理权 → MCP 授权** tab，可以：

- 查看服务运行状态、健康检查、版本与接入地址
- 一键生成密钥（只读 / 读写，名称可留空自动生成），**完整密钥仅显示一次**，列表只展示脱敏值
- 吊销密钥、重启服务
- 修改监听地址、域名、审计路径、启用开关并保存
- 下载**多平台通用 Skill 包** `wrtafterai-mcp-skill-0.3.0.zip`（WorkBuddy / Claude Code / Coze / 通用 MCP 客户端），
  内含 SKILL.md、55 个工具清单、配置示例与 token 安全说明；文件名由 `tools/versions.json` 统一给出

默认没有密钥。面板生成时默认 write（可改 readonly），生成后立即写入 UCI 并对运行中的服务生效，刷新页面即可看到脱敏项。

命令行等价操作：

```sh
wrtafterai-mcp token add office_agent readonly
wrtafterai-mcp token list
wrtafterai-mcp token revoke office_agent
```

## 开发

```sh
go build ./... && go vet ./... && go test ./...
```

架构与安全模型见主仓库 `wrtafterai-mcp插件设计_v1.md`。
