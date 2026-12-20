# MCP 工具完整参考

共 **55 个工具**：35 个只读（`readonly` token 可用），20 个受控写（需要 `write` token + 二次确认）。
工具名前缀 `router.`，参数以 JSON 对象传入。无参工具直接传 `{}`。

所有写工具共享三个参数：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `dry_run` | bool | 可省略；默认行为就是干跑，返回 `change_id` |
| `confirm` | bool | 执行阶段设为 `true` |
| `change_id` | string | 第一次干跑返回的 ID，5 分钟内有效且只能使用一次 |

## 总览与系统（只读）

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `router.system_info` | `verbose?: bool` | 型号、固件、内核、运行时间、负载、内存、温度 |
| `router.system_resources` | 无参 | CPU 核数/型号/频率、swap、1/5/15 负载、温度 |
| `router.disk_usage` | 无参 | 各挂载点容量、overlay 余量、外置盘标记 |
| `router.top_processes` | `count?: int`（1-20，默认 10） | CPU 占用最高的进程 |
| `router.system_log` | `lines?: int`（10-200，默认 80） | 系统日志 |
| `router.kernel_log` | `lines?: int`（10-200，默认 80） | 内核日志 |
| `router.service_status` | `service?: string` | init.d 服务启用与运行状态 |
| `router.docker_containers` | `all?: bool` | 容器名/状态/镜像；未装 Docker 时返回提示 |

## 网络与设备（只读）

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `router.network_interfaces` | 无参 | 接口名、设备、IP、网关、DNS、收发字节 |
| `router.wan_status` | 无参 | WAN / WAN6 的 up、协议、IP、网关、DNS |
| `router.wireless_clients` | 无参 | 每个无线接口的客户端 MAC、信号、速率 |
| `router.connected_devices` | 无参 | DHCP 租约 + ARP 合并的在线设备 |
| `router.dhcp_leases` | 无参 | DHCP 租约：主机名、IP、MAC、到期时间 |
| `router.connection_stats` | 无参 | conntrack 统计：TCP/UDP/ICMP、表上限 |
| `router.realtime_traffic` | 无参 | 接口实时收发速率（采样 1 秒） |
| `router.traffic_by_device` | 无参 | 分设备累计流量；需 nlbwmon |
| `router.public_ip` | 无参 | WAN IP 与出口公网 IP，判断 NAT/CGNAT |

## 诊断（只读）

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `router.dns_resolve` | `domain: string`, `server?: string` | nslookup 解析 |
| `router.dns_config` | 无参 | 上游 DNS 与 dnsmasq 自定义条目 |
| `router.routes` | 无参 | IPv4 全表 + IPv6 前 20 行 |
| `router.ping` | `host: string`, `count?: int`（1-10） | 丢包率与 RTT |
| `router.speed_test` | 无参 | 测速；需 speedtest-cli，最长 60 秒 |

## 配置与防火墙（只读）

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `router.get_config` | `package: string`, `section?: string` | 只读 uci 配置，敏感字段脱敏 |
| `router.wireless_config` | 无参 | WiFi 设备与接口配置，密码脱敏 |
| `router.firewall_rules` | 无参 | 区域、规则、端口转发摘要 |

## 硬盘与日志分析（新增只读）

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `router.disk_list` | 无参 | 块设备、分区、文件系统、挂载点；lsblk 不可用时降级读 `/proc/partitions` |
| `router.disk_smart` | `device: string`，如 `sda` / `nvme0n1` | SMART 健康与设备信息；需 smartmontools |
| `router.log_search` | `keyword?: string`, `level?: string`, `service?: string`, `lines?: int`（10-500，默认 100） | 按关键字/级别/服务过滤系统日志 |
| `router.log_stats` | 无参 | 日志级别统计与 Top 10 日志来源 |

## 磁盘挂载（受控写）

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `router.disk_mount` | `device: string` + 公共确认字段 | 挂载 `/dev/<device>` 到 `/mnt/<device>`，不格式化 |
| `router.disk_unmount` | `device: string` + 公共确认字段 | 从 `/mnt/<device>` 卸载 |

## 服务与网络（受控写）

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `router.service_control` | `service: string`, `action: string`（start/stop/restart/enable/disable） | 白名单服务控制 |
| `router.restart_network` | 公共确认字段 | 重启网络服务，会短暂断网 |
| `router.wifi_control` | `action: string`（enable/disable/restart） | 开关全部 AP 或重载 WiFi |

服务白名单：`dnsmasq`、`network`、`firewall`、`wifi`、`tailscaled`、`dockerd`、`nlbwmon`、`dropbear`、`uhttpd`、`sysntpd`、`rsyslog`、`logrotate`。

## 设备与租约（受控写）

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `router.set_static_lease` | `mac: string`, `ip: string`（IPv4）, `name?: string` | 添加 DHCP 静态租约 |
| `router.remove_static_lease` | `mac: string` | 删除匹配 MAC 的静态租约 |
| `router.block_device` | `mac: string` | 将 MAC 加入所有 AP 的 deny 列表 |
| `router.unblock_device` | `mac: string` | 从 deny 列表移除 MAC |

## 端口转发与 DNS（受控写）

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `router.add_port_forward` | `name: string`, `src_dport: int`, `dest_ip: string`（IPv4）, `dest_port: int`, `proto?: string`（tcp/udp/any，默认 any） | 添加 WAN→LAN IPv4 DNAT |
| `router.remove_port_forward` | `name: string` | 按名称删除端口转发 |
| `router.set_dns_server` | `server: string`（IPv4） | 添加 dnsmasq 上游 DNS，自动去重 |

## 配置写入与回滚（受控写）

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `router.set_hostname` | `hostname: string` | 设置主机名 |
| `router.set_config` | `changes: array<{package, section, option, value}>`，最多 20 项 | UCI 白名单写入，自动备份并按需重载服务 |
| `router.config_rollback` | `file?: string`（默认最近一次备份） | 从 `/etc/wrtafterai/backup/<timestamp>/` 恢复 `/etc/config` |

`router.set_config` 允许的包/字段：

- `system`: `hostname`, `timezone`, `zonename`, `description`, `notes`
- `network`: `ipaddr`, `netmask`, `gateway`, `dns`, `proto`
- `wireless`: `ssid`, `channel`, `disabled`, `txpower`, `band`, `htmode`, `encryption`
- `dhcp`: `leasetime`, `start`, `limit`
- `dropbear`: `Interface`, `Port`
- `tailscale`: `accept_dns`, `fw_mode`

密码、密钥、token 类字段都不在白名单内。

## Docker 管理与一句话部署（新增）

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `router.docker_status` | 无参 | dockerd 状态、data_root 是否落在系统 4G 分区、镜像/容器数、未完成事务 |
| `router.docker_app_catalog` | 无参 | 列出白名单模板：`newapi`（模型网关）、`filebrowser`（轻量 NAS / 照片存放）、`photoprism`（照片管理） |
| `router.docker_container_action` | `name: string`, `action: string`（start/stop/restart）+ 公共确认字段 | 启停或重启已有容器 |
| `router.docker_deploy_app` | `app: string`（模板 id）, `port?: int` + 公共确认字段 | 一句话部署：拉镜像 → 独立数据分区数据卷 → LAN-only 容器 → 健康检查 → 失败自动回滚 |

`router.docker_deploy_app` 的护栏：只接受模板 id，不接受任意镜像或任意 docker 参数；数据目录在系统分区时直接拒绝；
端口占用会拒绝；旧容器改名保留以便失败恢复；事务超时 900 秒由 watchdog 自动回滚。
Docker 是固件编译依赖，工具**不会执行 apk add**。请求经过新 API 网关才有真实 Token 用量与成本数据。

## 网络调度诊断（只读，4 个）

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `router.net_diagnose` | `target?: string`, `scope?: string`, `phase?: string` | 基于连接事件证据的分阶段诊断，返回事实（observations）/ 推断（hypotheses）/ 未知（unknowns）/ 建议（recommendations）；允许得出「不需要调控」 |
| `router.net_paths` | 无参 | 当前可判定路径：运行模式、动态枚举的 WAN 出口列表、降级理由 |
| `router.net_flow_view` | `range?: string`（10min/1h/6h/24h/7d） | 与 LuCI 面板共用的一次性聚合视图：节点、连线、指标、事件 |
| `router.net_events` | `filters?: object`, `limit?: int`（≤200） | 回溯查询历史连接事件：哪台设备访问过哪个域名、命中哪条规则/链/出口、上下行字节 |

这 4 个只读工具与「网络 → 网络调度」页面共用同一份连接事件证据。短连接可能漏采，
`note` 字段会说明捕获率限制，不要声称「完整流量审计」。

### 网络调度受控写（V0.2 新增，需 write token + 两段式确认）

| 工具 | 参数 | 用途 |
| --- | --- | --- |
| `router.net_qos_preview` | `interface: string`, `upload_kbps: int`（100-1000000）, `download_kbps: int`, `qdisc?: string`（cake/fq_codel，默认 cake） | 只读干跑：检查固件依赖、SQM/QoSify 冲突、接口是否为真实 WAN 出口，返回 `supported`、`reasons`、`plan`（影响范围与受保护通道）。不写盘 |
| `router.net_qos_apply` | 同上 + `confirm?: bool`, `change_id?: string` | 应用单个 CAKE 整形策略到 WAN 出口；先备份 sqm 配置，重启 sqm，失败自动回滚 |
| `router.net_qos_rollback` | `backup?: string`（可省略，默认最近一次）, `confirm?: bool`, `change_id?: string` | 从时间戳备份恢复 sqm 配置并重启 sqm |

`net_qos_preview` 的 `supported=false` 或 `reasons` 非空时不得 apply。WAN 出口列表来自 `router.net_paths` 的 `wans[]`，
不要把 LAN / br-lan / lo 传给 `interface`——那会切断管理通道，服务端会拒绝。

QoS 参数示例（干跑 → 执行）：

```json
// 第一步：干跑
{ "interface": "wan", "upload_kbps": 90000, "download_kbps": 90000, "qdisc": "cake" }
// 第二步：执行（change_id 来自第一步返回）
{ "interface": "wan", "upload_kbps": 90000, "download_kbps": 90000, "confirm": true, "change_id": "<change_id>" }
```

## 参数示例

```json
{ "lines": 120 }
{ "domain": "wrt.afterai.tech" }
{ "domain": "example.com", "server": "223.5.5.5" }
{ "host": "223.5.5.5", "count": 4 }
{ "keyword": "dnsmasq", "level": "error", "lines": 80 }
{ "device": "sda1" }
{ "service": "dnsmasq", "action": "restart" }
{ "app": "filebrowser" }
{ "action": "disable" }
{ "mac": "AA:BB:CC:DD:EE:FF", "ip": "192.168.31.50", "name": "nas" }
{ "mac": "AA:BB:CC:DD:EE:FF" }
{ "name": "web", "src_dport": 8080, "dest_ip": "192.168.31.10", "dest_port": 80, "proto": "tcp" }
{ "server": "223.5.5.5" }
{ "hostname": "wrtafterai" }
{ "changes": [{"package": "system", "section": "@system[0]", "option": "timezone", "value": "CST-8"}] }
```

写操作示例（两步）：

```json
// 第一步：干跑
{ "service": "dnsmasq", "action": "restart" }
{ "app": "filebrowser" }

// 第二步：执行（change_id 来自第一步返回）
{ "service": "dnsmasq", "action": "restart", "confirm": true, "change_id": "<change_id>" }
```

## 场景决策树

- **「网络断了」**：`wan_status` → `public_ip` → `dns_resolve` → `ping` → `routes` → `system_log`
- **「WiFi 慢」**：`wireless_clients` → `realtime_traffic` → `log_search`
- **「谁占了带宽」**：`traffic_by_device` → `connection_stats`
- **「设备掉了」**：`connected_devices` → `dhcp_leases` → `log_search`
- **「服务挂了」**：`service_status` → `system_log` → `kernel_log` → `service_control`
- **「硬盘健康」**：`disk_list` → `disk_smart`
- **「让我给某设备留个固定 IP」**：`connected_devices` 查 MAC → `set_static_lease`
- **「从外面访问家里服务」**：`add_port_forward`
- **「装个 NAS 存照片」**：`docker_app_catalog` → `docker_deploy_app`（`app=filebrowser` 或 `photoprism`）→ `docker_status`
- **「AI 网关 / Token 用量在哪」**：`docker_status` → 检查 data_root 是否在独立分区 → `docker_containers`

## 降级与限制

- 工具返回的 `note` 字段说明降级原因（如 smartctl 不可用、nlbwmon 未安装），应如实转述。
- 日志与路由表有截断上限，不要声称"完整日志"。
- Docker 工具不执行 apk add；裁剪掉 Docker 的固件里 `docker_status` 会给出提示，不要当成故障或尝试装包。
- `docker_deploy_app` 只允许目录里的模板，健康检查失败会自动回滚并如实转述。
- 写操作不提供任意 shell、不提供任意 uci、不提供 reboot/格式化/apk 增删。
- `change_id` 5 分钟过期且只能使用一次；过期后重新干跑。
