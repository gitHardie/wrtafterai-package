# 网络诊断：分阶段规则、证据分级与结论表述

## 三条硬规则

1. **区分事实、推断、未知**。observations 只写已确认事实（来自连接事件、接口计数、检测结果）；hypotheses 写推断并说明依据；unknowns 写查不出来的部分。字段缺失留空，禁止填推测值。
2. **允许得出「不需要调控」的结论**。不是所有网络问题都是带宽问题；代理节点 RTT 高、DNS 异常、Wi-Fi 重传、服务端限流都要先排除。
3. **先判「该不该调」，再谈「怎么调」**。V0.2 有受控 QoS 写工具，但「建议调控」仍不得暗示「已应用」——必须先经 `router.net_qos_preview` 干跑并拿到用户确认，才用 `router.net_qos_apply` 执行。只有确认存在真实本地带宽竞争且定位到接口与方向，才进入调控流程；否则明确说「不建议调整流量分配」。

## 分阶段

| 阶段 | 内容 | 工具 | 约束 |
|---|---|---|---|
| 一阶段（快） | 接口、WAN、当前流量、DNS、代理状态 | `router.system_info`、`router.network_interfaces`、`router.wan_status`、`router.realtime_traffic`、`router.dns_config`、`router.service_status`、`router.net_paths` | 只读，默认执行 |
| 二阶段（深） | 历史连接证据、路径/规则/出口链、按设备/域名聚合 | `router.net_events`、`router.net_flow_view`、`router.connection_stats`、`router.traffic_by_device`、`router.log_search` | 按需，有超时与并发上限 |
| 三阶段（观察） | 1–5 分钟连续观察 | `router.net_flow_view` 轮询 | 需明确告知用户 |

## 结论判据（按优先级）

1. `api` 检测不可用（`external-controller` 不可达）→ 代理/分流状态不可观测，先查 OpenClash，不建议调整流量分配。
2. `dns` 检测不可用（无 logqueries 实测）→ 本地 DNS 解析过程无实测记录，解析异常可能被误判为网速慢；先排查 DNS。
3. 代理节点 RTT 高而 WAN 空闲 → 建议换节点，不建议调控。
4. Wi-Fi 重传 / 信号差 → 排查无线，不建议调控。
5. 只有确认本地带宽竞争且能定位接口与方向 → 才进入调控流程：`net_qos_preview` 干跑 → 用户确认 → `net_qos_apply` → 必要时 `net_qos_rollback`。preview 报不支持时不 apply。

## 证据分级

- `high`：域名来自 `metadata.host`/sniffer 且规则或出口链齐备。
- `medium`：有真实目的 IP 或规则之一，域名来自 DNS 补查/反查。
- `low`：仅 IP:端口，或域名与目的 IP 无法互证。
- `unknown`：字段缺失、fake-ip 且无域名、路径判定失败。

## 必须写进 unknowns 的项

- 端侧进程名不属于本插件能力范围（可由其他 Skill 配合，源端口 `sp` 只用于定位连接）。
- HTTPS/QUIC/ECH 下页面内容不可见，只能拿到域名/SNI、目的 IP 与端口。
- fake-ip 掩盖真实目的 IP；`198.18.0.0/15` 不得用于 IP 分类或策略匹配。
- 短连接在采样间隔内开闭不可捕获，捕获率受采集频率限制，不构成完整流量审计。
- 多 WAN/最小模式下 Clash 规则链「不适用」（能力不存在），与「未知」（数据缺口）是两种状态，不得混用。
