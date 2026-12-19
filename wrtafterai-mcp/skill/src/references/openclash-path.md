# OpenClash 下的路径判定与置信度

## 数据源

Mihomo 的 `external-controller`（OpenClash 默认 `0.0.0.0:9090`，UCI `openclash.config.cn_port`，Bearer `openclash.config.dashboard_password`）提供只读 API。metacubexd / zashboard 只是静态前端，本插件作为同一 API 的客户端，不抓页面、不改 OpenClash 代码。

只读白名单：`GET /configs`、`/connections`、`/traffic`、`/rules`、`/proxies`、`/dns/query`。禁止任何写 HTTP 方法。

`/connections` 关键字段：`id`、`start`、`upload`、`download`、`rule`、`rulePayload`、`chains[]`、`metadata.{sourceIP,sourcePort,host,destinationIP,destinationPort,network,type}`。`upload`/`download` 是**累计值**，聚合只取「末次累计 − 首次累计」的差值（close 事件）或 checkpoint 差值，绝不把每轮快照累加。

## fake-ip（第一技术前提）

真机实证：dnsmasq 被 OpenClash 改为 `server=127.0.0.1#7874`、`noresolv=1`，未命中本地记录时返回 `198.18.0.0/15` 的 fake-ip。因此：

- 目的 IP 落在 `198.18.0.0/15` → `fake_ip=true`，图上标「代理路径 · 真实目的地未知」，禁止画成直连外网。
- 不拿该 IP 做 IP 分类、策略匹配或路径推断；unknowns 加 `real_destination_ip`。
- 域名优先取 `metadata.host`（核心 `sniffer` + `force-dns-mapping` 已启用）。
- `/dns/query?name=` 只用于按需补查，标 `host_src=dns_query`，注明「补查值，非当时实测」。
- `store-fake-ip` / `fake-ip-filter` 由 `yml_change.sh` 生成，检测项 `sniff` 报告其状态；不可用时 `host` 为空比例上升，置信度降为 low。

## 本地 DNS 解析过程

dnsmasq 默认不记查询日志。开 `logqueries`（`dnslog` 开关）才标「实测」，需评估日志量与写盘，默认关闭。未开启时解析过程只能标「补查」，不能写成当时实测。

## 路径语义

| `path` | 含义 | `egress` |
|---|---|---|
| `openclash` | 经代理节点 | `chains[last]` 节点名 |
| `direct` | 直连（chains 末项为 DIRECT） | `direct` |
| `wan` | 多 WAN 简单模式下的出口 | `wans[]` 枚举出的逻辑接口名（N 个，不写死） |
| `unknown` | 判不出 | 空字符串 |

`chains` 与 `rule` 在无 OpenClash API 时标「不适用」，不是「未知」。

## 多 WAN 出口判定

`wans[]` 来自 `ubus network.interface dump` 中带默认路由的逻辑接口，结合 `ip rule` / `ip route show table` 补策略路由表映射。真实目的 IP 可用 `ip route get` 解析出口设备再匹配 `wans[].device`；fake-ip 或判不出时 `egress=""`，不按轮询或哈希伪造。

## 置信度

见 `network-diagnosis.md` 的证据分级。核心版本差异可能导致字段缺失：客户端必须做字段存在性检查，缺字段落空值 + `unknowns`，不可 panic 或猜值。
