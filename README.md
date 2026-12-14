# WrtAfterAI Package

WrtAfterAI 固件的插件仓库（feed），从 [kenzok8/small-package](https://github.com/kenzok8/small-package) 定期同步并做 apk 兼容治理。

> **基座**: ImmortalWrt 25.12+（apk 原生包管理，opkg 已被上游移除）
> **主页**: https://wrt.afterai.tech

## 仓库结构

| 文件 | 作用 |
| --- | --- |
| `SYNC_LIST` | 同步白名单（每行一个包名） |
| `sync-from-upstream.sh` | 本地同步 + 清理 + 自动修复 + 审计 |
| `apk-compat-check.sh` | apk 兼容审计（只读，CI 门禁） |
| `apk-compat-fix.sh` | apk 兼容自动修复（默认 dry-run，`--apply` 写入） |
| `.github/workflows/sync.yml` | 每周自动同步：同步 → 清理 → 修复 → 审计 → 提交 |
| `.github/workflows/build-test.yml` | ImmortalWrt 25.12 逐包编译测试 |
| `luci-theme-wrtafterai/` | 自有 Quiet Intelligence 主题（暗色优先、排版优先、命令面板） |
| `wrtafterai-mcp/` | 路由器 MCP 服务与配套多平台 Skill |
| `luci-app-wrtafterai-aigw/` | 「服务 → AI 网关」一页式部署向导（New API + 独立数据分区） |

## 自有独立项目

除了从上游同步的第三方插件，这个 feed 里由 WrtAfterAI 自己维护的项目是彼此独立的小项目，
可以单独选用、单独升级，不与固件强绑定。后续新增的自有插件包也会列在这里。

| 包 | 版本 | 作用 | 默认固件 |
| --- | --- | --- | --- |
| `luci-theme-wrtafterai` | 0.3.7 | Quiet Intelligence LuCI 主题（独立设计体系） | 选中，可选 |
| `wrtafterai-mcp` | 0.2.0 | 路由器 MCP 服务与多平台通用 Skill 包（48 工具，含 Docker 管理与一句话部署） | 选中 |
| `luci-app-wrtafterai-aigw` | 0.1.18 | 「服务 → AI 网关」一页式部署向导，独立分区 + watchdog 回滚 | 选中，可选 |

### `luci-theme-wrtafterai` 是可选主题包

- 编译开关就是标准的 `CONFIG_PACKAGE_luci-theme-wrtafterai=y`；从 `.config.seed` 里去掉后，
  LuCI 与 WrtAfterAI Hub 仍然正常工作（Hub 自带样式，不依赖主题）。
- 安装时只注册 `luci.themes.WrtAfterAI=/luci-static/wrtafterai`，**不抢默认主题**。
  出厂默认主题由固件仓库 `tools/wrtafterai.conf` 的 `DEFAULT_THEME` 与
  `DEFAULT_THEME_MEDIAURL` 决定；想用 `bootstrap` 或 `glass` 作默认，改这两个值即可。
- 已安装的系统里也可随时在 LuCI「系统 → 系统 → 语言与界面」切换主题，升级不会覆盖选择。
- 设计体系（tokens / shell / primitives / patterns / luci-compat / responsive）、明暗与响应式规则，
  见官网文档「主题与界面」。

## apk 兼容规则速查

| opkg | apk |
| --- | --- |
| `opkg install` | `apk add` |
| `opkg remove` | `apk del` |
| `opkg update` | `apk update` |
| `/etc/opkg/distfeeds.conf` | `/etc/apk/repositories.d/distfeeds.list` |
| `/etc/opkg/customfeeds.conf` | `/etc/apk/repositories.d/customfeeds.list` |
| `/var/lib/opkg`、`/usr/lib/opkg` | `/lib/apk/db` |
| conffiles | `/etc/apk/protected_paths.d/` |
| `.ipk` | `.apk` |

官方对照表：[opkg-to-apk cheatsheet](https://openwrt.org/docs/guide-user/additional-software/opkg-to-apk-cheatsheet)

## 本地使用

```bash
# 同步并体检（修复为 dry-run 预览）
./sync-from-upstream.sh

# 确认后写入修复
./sync-from-upstream.sh --apply

# 单独审计
bash apk-compat-check.sh
```

## 变更记录

- 2026-10-07：新增自有包 `wrtafterai-mcp` v0.1.0（M0：12 只读工具 + token 管理 + 一键 setup/tunnel/doctor）
- 2026-10-07：移除 `luci-app-xunlei`（闭源 binary 无维护，25.12/apk 下无法可靠适配）
- 2026-10-07：项目由 rclaw 改名 wrtafterai，引入 apk 兼容审计/修复流水线
- 2026-12-05：新增自有主题 `luci-theme-wrtafterai` v0.1.0（Quiet Intelligence）
- 2026-12-07：主题升到 0.3.2 并改为真正可选包；默认主题交由固件仓库配置决定
