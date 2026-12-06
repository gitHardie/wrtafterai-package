include $(TOPDIR)/rules.mk

PKG_NAME:=luci-theme-wrtafterai
PKG_VERSION:=0.3.2
PKG_RELEASE:=1
PKG_LICENSE:=GPL-2.0
PKG_MAINTAINER:=AfterAI

LUCI_TITLE:=WrtAfterAI Quiet Intelligence Theme
LUCI_DESCRIPTION:=High-density, adaptive LuCI operations theme for WrtAfterAI
LUCI_DEPENDS:=+luci-base
LUCI_PKGARCH:=all
LUCI_MINIFY_CSS:=0
LUCI_MINIFY_JS:=0

include $(TOPDIR)/feeds/luci/luci.mk

$(eval $(call BuildPackage,$(PKG_NAME)))
