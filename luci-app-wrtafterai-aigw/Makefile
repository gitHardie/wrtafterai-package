# SPDX-License-Identifier: MIT
#
# WrtAfterAI AI Gateway - 服务 -> AI 网关，一页式部署向导
# Docker 由固件编译依赖内置（不通过 apk add 运行时安装）。
include $(TOPDIR)/rules.mk
PKG_NAME:=luci-app-wrtafterai-aigw
PKG_VERSION:=0.1.18
PKG_RELEASE:=1
PKG_MAINTAINER:=gitHardie <gitHardie@users.noreply.github.com>
PKG_LICENSE:=MIT
LUCI_TITLE:=WrtAfterAI AI Gateway (New API setup wizard)
LUCI_DEPENDS:=+luci-base +luci-compat +wrtafterai-settings +docker +dockerd +luci-app-dockerman \
	+block-mount +parted +e2fsprogs +f2fs-tools
LUCI_PKGARCH:=all
PKG_CONFIG_DEPENDS:=CONFIG_PACKAGE_$(PKG_NAME)
include $(TOPDIR)/feeds/luci/luci.mk
# call BuildPackage - OpenWrt buildroot signature
# include/scan.mk 靠 grep "call BuildPackage" 收录包；实际 eval 由 luci.mk 末尾完成，此处不重复调用。
# root/ 与 htdocs/ 由 luci.mk 自动复制；视图文件名带版本，避免浏览器复用旧 JS。
define Package/$(PKG_NAME)/conffiles
/etc/config/wrtafterai-aigw
endef
define Package/$(PKG_NAME)/description
  One-page setup wizard for the WrtAfterAI AI gateway (New API in Docker).
  Handles data volume on a dedicated partition, LAN-only port, credentials,
  unified Base URL, and watchdog rollback on failed deployment.
  Docker itself is a build-time dependency, never installed at runtime.
endef
