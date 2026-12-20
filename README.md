# WrtAfterAI Package

WrtAfterAI 固件的插件仓库（feed）：定期同步一批第三方插件并做 apk 兼容治理，同时维护四个自有项目。

> 主页 https://wrt.afterai.tech ｜ 固件仓库 [wrtafterai](https://github.com/gitHardie/wrtafterai)

## 自有项目

四个项目彼此独立，可单独选用、单独升级，不与固件强绑定。包版本与工具数量的唯一源在固件仓 `tools/versions.json`。

| 包 | 版本 | 作用 | 默认固件 |
| --- | --- | --- | --- |
| `luci-theme-wrtafterai` | 0.3.7 | Quiet Intelligence LuCI 主题（独立设计体系） | 选中，可选 |
| `wrtafterai-mcp` | 0.3.0 | 路由器 MCP 服务与多平台通用 Skill 包（55 工具） | 选中 |
| `luci-app-wrtafterai-netsched` | 0.2.4 | 「网络 → 网络调度」流量面板、全链路回溯审计与流量调度（全局 CAKE 整形 + 按 IP 临时 / 长期限流） | 选中 |
| `luci-app-wrtafterai-aigw` | 0.1.18 | 「服务 → AI 网关」一页式部署向导 | 选中，可选 |

主题是标准可选包：从编译配置里去掉不影响 LuCI 与 Hub；安装时不抢默认主题，出厂默认由固件仓配置决定；已装设备可在 LuCI「系统 → 语言与界面」随时切换。设计说明见[官网文档](https://wrt.afterai.tech/docs/05-theme.md)。

## 同步与治理

feed 从 [kenzok8/small-package](https://github.com/kenzok8/small-package) 同步，CI 每周自动做「同步 → 清理 → 兼容修复 → 审计 → 编译测试」。本地命令：

```bash
./sync-from-upstream.sh            # 同步并体检（修复为 dry-run 预览）
./sync-from-upstream.sh --apply    # 确认后写入修复
bash apk-compat-check.sh           # 单独审计（只读）
```

apk 与旧包管理器的命令差异见官方 [opkg-to-apk 对照表](https://openwrt.org/docs/guide-user/additional-software/opkg-to-apk-cheatsheet)。
