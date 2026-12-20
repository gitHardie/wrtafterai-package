# 带宽调控（QoS）：适用条件、确认流程与安全边界

V0.2 提供受控 QoS 写工具，把「判断」与「调控」分开：AI 判断该不该调，人确认后才调，
工具负责安全地落地与回退。核心原则是**能不调就不调**。

## 什么情况下才调控

必须同时满足：

1. 诊断（`router.net_diagnose`）证据指向**真实本地带宽竞争**，而非代理节点、DNS、无线或服务端问题。
2. 能定位到具体接口（`router.net_paths` 的 `wans[]`）与方向（上行 / 下行）。
3. `router.net_qos_preview` 返回 `supported=true` 且 `reasons` 无阻断项。

不满足任一条，就不进入调控，向用户说明原因即可。

## 明确不该用 QoS 的情况

| 现象 | 真实原因 | 正确做法 |
| --- | --- | --- |
| 代理节点 RTT 高、WAN 空闲、队列正常 | 代理 / 远端 | 换节点，不调 QoS |
| 单域名慢、其余正常 | 服务端 / 线路 / 分流规则 | 查分流（见 `openclash-path.md`），不调 QoS |
| DNS 解析慢或失败 | 本地 DNS | 修 DNS，不调 QoS |
| Wi-Fi 重传 / 信号弱 | 无线侧 | 排查无线，不调 QoS |

今天的真实案例：浏览器打开某站点报「连接已关闭」但能 ping，根因是连接被 OpenClash 送到
不稳定的代理出口、TLS 握手被掐断（事件里有上行请求、下行 0 字节）。这类问题属于分流规则
「漏网之鱼」，**要修的是分流规则，不是 QoS**。

## 确认流程（两段式，沿用现有 Guard）

```text
诊断确认本地拥塞
  → AI 生成策略建议（不执行）
  → router.net_qos_preview 干跑：依赖检查 + 冲突检查 + 影响范围
  → 向用户复述 plan 并确认
  → router.net_qos_apply（带 change_id + confirm=true）
  → 对比优化前后指标
  → 效果不佳或异常 → router.net_qos_rollback
```

写操作复用统一的 Guard：write token + 白名单 + 干跑 + `change_id` 二次确认 + UCI 备份 + 审计，
**不新增第二套确认或回滚链路**。

## preview 会检查什么

- **固件依赖**：`tc`、`/etc/init.d/sqm`、cake qdisc、ifb。缺 tc 或 sqm-scripts 时 `supported=false`，
  如实转述「需补固件依赖并重新编译」，不要写不会生效的配置。
- **队列管理者冲突**：检测到用户自装且启用的 SQM queue 或 qosify 时拒绝接管，不静默覆盖。
- **接口合法性**：`interface` 必须是运行时枚举出的 WAN 出口（来自 `router.net_paths`）；
  LAN / br-lan / lo 会被拒绝，避免切断管理通道。
- **影响范围**：`plan` 给出限速值、qdisc、受保护通道（SSH / LuCI / Tailscale / MCP 8443 不受影响）。

## 安全边界

- 策略只作用于单个 WAN 出口，用 CAKE 的公平队列（`piece_of_cake.qos`）自动抑制单设备抢占，
  不引入逐设备规则。
- 同一出口同一方向只允许一个队列管理者；不覆盖用户自装配置。
- apply 前自动备份 sqm 配置；写后回读验证，sqm 重启失败时自动回滚。
- 限速值范围 100–1000000 kbps；qdisc 仅 cake / fq_codel。
- 效果不佳或异常，用 `router.net_qos_rollback` 回退到 apply 前状态。
