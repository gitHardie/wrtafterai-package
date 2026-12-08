# luci-app-wrtafterai-aigw

WrtAfterAI 的「服务 → AI 网关」一页式部署向导，独立可选包（当前 0.1.0）。

## 它解决什么

把 New API 这类模型网关部署到路由器上的 Docker 里，以前要懂分区、挂载、`docker run`、端口和凭据；
本插件把这些收进一个页面：看清当前状态 → 配独立数据分区 → 设端口/镜像/密钥 → 部署 → 复制统一 Base URL。
用户不需要 SSH、不需要跳转 Docker 菜单、不需要敲命令。

## 依赖与边界

- `LUCI_DEPENDS` 声明 `+docker +dockerd +luci-app-dockerman +luci-compat +block-mount +parted +e2fsprogs +f2fs-tools`：
  **Docker 是编译期依赖，不是运行时安装的包**。页面不会执行 `apk add`；若固件裁剪掉 Docker，只给出明确提示。
- 固件的 4G rootfs/overlay 只给基础系统与 apk 使用。向导强制要求 Docker 数据目录落在独立分区，
  `is_overlay_path` 检查不通过时禁止部署。
- 只监听 LAN IP，不放行 WAN；会话密钥 0600 保存在独立数据分区，不进 web 根目录。
  上游模型服务商 API Key 与受控子令牌由 New API 后台管理，本包不代存、不读取。
- 不修改网络、防火墙、主题与其他 UCI 配置；容器日常管理仍由 Docker 菜单负责。

## 组成

| 路径 | 作用 |
| --- | --- |
| `root/usr/share/luci/menu.d/` | 注册「服务 → AI 网关」 |
| `root/usr/share/rpcd/acl.d/` | 受限 ubus 权限（status/preview 读，写操作单独授权） |
| `root/usr/share/rpcd/ucode/wrtafterai_aigw.uc` | ubus 对象 `wrtafterai_aigw`，严格参数校验 + 二次确认 token |
| `root/usr/libexec/wrtafterai-aigw/aigw-helper.sh` | 唯一可触碰 Docker/分区的后端；事务 + 备份 + 回滚 + watchdog |
| `htdocs/.../view/wrtafterai/aigw.js` | 单页状态机向导（LuCI JS view） |
| `root/etc/init.d/wrtafterai-aigw` | watchdog 守护进程（每 60s） |
| `root/etc/config/wrtafterai-aigw` | 端口、镜像、容器名、挂载点等默认值 |

## 事务与回滚

所有写操作遵循：干跑预览（返回 5 分钟有效的 `confirm_token`）→ 页面二次确认 → 后台事务执行 → 前端轮询进度。

- 分区事务：备份 `/etc/config/{wrtafterai-aigw,dockerd,fstab}` → 格式化 → fstab 挂载 → 迁移 `dockerd.globals.data_root` → 重启 dockerd 并复检；失败恢复备份配置。
- 部署事务：备份旧容器 inspect → 旧容器改名保留 → 拉镜像 → 起容器 → 健康检查；失败删除新容器、把旧容器改回原名并启动。
- `watchdog`：事务或作业超过 900s 自动回滚，即使 rpcd/浏览器中断也能兜底。回滚只动 Docker 容器与上述配置。

## 用法与许可

编译开关 `CONFIG_PACKAGE_luci-app-wrtafterai-aigw=y`（完整版固件默认选中）。
部署后把客户端的 OpenAI 兼容 Base URL 指向页面给出的地址——**请求经过网关才有真实用量与成本数据**。

New API 为 AGPLv3：本包只部署官方镜像并生成配置，不修改其源码、不内置镜像 tar 包。
官方仓库：https://github.com/Calcium-Ion/new-api ；Docker 镜像：`calciumion/new-api`。
建议生产使用固定已验证的镜像 tag，而非 `latest`。本包自身代码为 MIT。
