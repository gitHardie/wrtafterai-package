# SPDX-License-Identifier: MIT
#
# WrtAfterAI 网络调度 - 全链路观测、回溯审计与受控 QoS 调控（V0.2）
include $(TOPDIR)/rules.mk
PKG_NAME:=luci-app-wrtafterai-netsched
PKG_VERSION:=0.2.0
PKG_RELEASE:=1
PKG_MAINTAINER:=gitHardie <gitHardie@users.noreply.github.com>
PKG_LICENSE:=MIT
LUCI_TITLE:=WrtAfterAI Network Traffic Scheduler
LUCI_DEPENDS:=+luci-base +luci-compat +wrtafterai-mcp +curl
LUCI_PKGARCH:=all
PKG_CONFIG_DEPENDS:=CONFIG_PACKAGE_$(PKG_NAME)
include $(TOPDIR)/feeds/luci/luci.mk
# include/scan.mk 靠 grep "call BuildPackage" 收录包；实际 eval 由 luci.mk 末尾完成，此处不重复调用。
# root/ 与 htdocs/ 由 luci.mk 自动复制；视图文件名带版本，避免浏览器复用旧 JS。
define Package/$(PKG_NAME)/conffiles
/etc/config/wrtafterai-netsched
/etc/wrtafterai/netsched/api.secret
endef
define Package/$(PKG_NAME)/description
  WrtAfterAI Network Traffic Scheduler: connection-event collection, full-path
  evidence, dynamic flow view and retroactive audit for AI-assisted diagnosis.
  V0.2 adds guarded QoS control (dry-run, confirm, backup, rollback) on real WAN egress only.
endef
