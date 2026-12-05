#!/bin/bash
# ============================================================
# apk-compat-check.sh — WrtAfterAI 插件 apk 兼容性审计（只读）
#
# 面向 ImmortalWrt / OpenWrt 25.12+（apk 原生，opkg 已移除）。
# 用途：CI 门禁 + 本地体检。只报告，不修改文件。
#
# 与旧版的关键区别：
#   - 不扫描文档（*.md / *.po / *.txt）与 .github 配置，历史对照表不再误报
#   - 能识别 opkg/apk 双分支兼容代码：只要命中行附近存在 apk 对应分支，
#     即判为 COMPAT（兼容），不计入 ERROR
#   - 支持 .apk-audit-ignore 白名单（按 glob 路径豁免已确认安全的第三方文件）
#
# 用法:
#   bash apk-compat-check.sh [扫描目录]      # 默认当前目录
# 退出码:
#   0 = 通过（允许存在 WARN / COMPAT）
#   1 = 存在 ERROR 级问题，必须处理
# ============================================================

set -u

SCAN_ROOT="${1:-.}"
cd "$SCAN_ROOT" 2>/dev/null || { echo "错误: 目录不存在 $SCAN_ROOT"; exit 1; }

ERRORS=0
WARNS=0
COMPATS=0
REPORT_FILE=$(mktemp)

# ---------- 加载白名单 ----------
IGNORE_FILE=".apk-audit-ignore"
IGNORES=()
if [ -f "$IGNORE_FILE" ]; then
    while IFS= read -r raw || [ -n "$raw" ]; do
        line="${raw%%#*}"
        line="$(printf '%s' "$line" | xargs 2>/dev/null || printf '%s' "$line")"
        [ -n "$line" ] && IGNORES+=("$line")
    done < "$IGNORE_FILE"
fi

is_ignored() {
    local f="$1" pat
    for pat in "${IGNORES[@]}"; do
        # shellcheck disable=SC2053
        case "$f" in $pat) return 0 ;; esac
    done
    return 1
}

# 判断命中行是否为注释（前导空白后以 # 开头）
is_comment() {
    local line="$1"
    printf '%s' "$line" | grep -qE '^[[:space:]]*#'
}

# 判断命中行附近是否存在 apk 对应分支（兼容代码）
# 采用两条判据：
#   1) 命中行 ±40 行窗口内有 apk 命令（覆盖 openclash 这类长 if/elif 分支块）
#   2) 整个文件同时出现 opkg 与 apk 分支判断标志（如 -x /bin/opkg 与 -x /usr/bin/apk）
# $1=文件 $2=行号 $3=apk 正则
has_apk_branch() {
    local f="$1" ln="$2" pat="$3"
    [ -f "$f" ] || return 1
    local start=$(( ln > 40 ? ln - 40 : 1 ))
    local end=$(( ln + 40 ))
    if sed -n "${start},${end}p" "$f" 2>/dev/null | grep -qE "$pat"; then
        return 0
    fi
    # 文件级双分支判定
    if grep -qE '/bin/opkg|/usr/lib/opkg' "$f" 2>/dev/null && \
       grep -qE '/usr/bin/apk|/lib/apk/db|pkg_type|apk add' "$f" 2>/dev/null; then
        return 0
    fi
    return 1
}

# $1=级别 $2=规则 $3=opkg grep 正则 $4=apk 对应分支正则 $5=建议
emit() {
    local level="$1" rule="$2" pattern="$3" apk_pattern="$4" advice="$5"
    local hits
    hits=$(grep -rnE \
        --exclude-dir=.git \
        --exclude-dir=.github \
        --exclude=apk-compat-check.sh \
        --exclude=apk-compat-fix.sh \
        --exclude='*.po' --exclude='*.pot' --exclude='*.mo' \
        --exclude='*.md' --exclude='*.txt' --exclude='*.svg' \
        "$pattern" . 2>/dev/null || true)
    [ -z "$hits" ] && return 0
    local f ln rest content
    while IFS= read -r hit; do
        [ -z "$hit" ] && continue
        f="${hit%%:*}"
        rest="${hit#*:}"
        ln="${rest%%:*}"
        content="${rest#*:}"
        content=$(printf '%s' "$content" | tr -d '\t' | cut -c1-110)

        # 注释行不算真实调用（文档性说明）
        if is_comment "$content"; then
            printf '[SKIP] %-22s | %s:%s | %s\n' "$rule" "$f" "$ln" "$content" >> "$REPORT_FILE"
            continue
        fi

        # 白名单豁免
        if is_ignored "$f"; then
            printf '[SKIP] %-22s | %s:%s | %s\n' "$rule" "$f" "$ln" "$content" >> "$REPORT_FILE"
            continue
        fi

        # 双分支兼容代码：附近有 apk 对应分支即判兼容
        if [ -n "$apk_pattern" ] && has_apk_branch "$f" "$ln" "$apk_pattern"; then
            printf '[COMPAT] %-20s | %s:%s | %s\n' "$rule" "$f" "$ln" "$content" >> "$REPORT_FILE"
            COMPATS=$((COMPATS + 1))  # 兼容项不计入 ERROR
            continue
        fi

        printf '[%s] %-22s | %s:%s | %s\n           建议: %s\n' "$level" "$rule" "$f" "$ln" "$content" "$advice" >> "$REPORT_FILE"
        if [ "$level" = "ERROR" ]; then
            ERRORS=$((ERRORS + 1))
        else
            WARNS=$((WARNS + 1))
        fi
    done <<< "$hits"
}

echo "=========================================="
echo "  WrtAfterAI apk 兼容性审计"
echo "  扫描目录: $(pwd)"
echo "  时间: $(date '+%Y-%m-%d %H:%M:%S')"
echo "=========================================="
echo

APK_CMD='\bapk[[:space:]]+(add|del|info|update|upgrade|list|search|fix)\b|/usr/bin/apk|pkg_type|apk_installed|apk_exists'

# ---------- ERROR 级（必须修复，CI 阻断） ----------
# R1 运行时脚本调用 opkg 命令（若无 apk 分支则报错）
emit ERROR "R1 opkg 命令调用" \
    '\bopkg[[:space:]]+(install|remove|update|upgrade|list|info|search|files|export|flag|hold|unhold)\b' \
    "$APK_CMD" \
    'opkg install→apk add；remove→apk del；update→apk upgrade/update；list-installed→apk info；files→apk info -L'

# R2 引用已失效的 opkg 文件路径
emit ERROR "R2 opkg 路径引用" \
    '/etc/opkg|/usr/lib/opkg|/usr/share/opkg|/var/lib/opkg|distfeeds\.conf|customfeeds\.conf' \
    '/lib/apk/db|/etc/apk/|repositories\.d|/usr/bin/apk' \
    '/etc/opkg/distfeeds.conf→/etc/apk/repositories.d/distfeeds.list；customfeeds→repositories.d/customfeeds.list；/var/lib/opkg、/usr/lib/opkg→/lib/apk/db'

# R3 Makefile 依赖 opkg 或 luci-app-opkg（25.12 均已移除，无兼容分支概念）
emit ERROR "R3 依赖 opkg / luci-app-opkg" \
    '(DEPENDS|LUCI_DEPENDS)[^=]*=.*(\+opkg\b|luci-app-opkg)' \
    '' \
    '删除该依赖；LuCI 软件包管理页已内置于 luci-mod-system（apk 后端）'

# ---------- WARN 级（建议修复，不阻断） ----------
emit WARN "R4 IPKG/ipkg 打包调用" \
    'IPKG_BUILD|\bipkg[[:space:]]+(install|remove|build)\b' \
    "$APK_CMD" \
    '构建系统按 CONFIG_USE_APK 自动产出 .apk，移除自定义打包调用'

emit WARN "R5 PKG_EXT 硬编码 ipk" \
    'PKG_EXT[^=]*:=.*ipk' '' \
    '删除硬编码；包格式由构建系统自动决定'

emit WARN "R6 PKG_VERSION 含 ~" \
    '^PKG_VERSION:=.*~' '' \
    '将 ~ 替换为 - 或 _'

emit WARN "R7 引用 luci-app-opkg" \
    'luci-app-opkg' '' \
    '25.12 无此应用；如需软件包管理入口，依赖 luci-mod-system 即可'

# ---------- 汇总 ----------
echo "-------------- 审计明细 ---------------"
if [ -s "$REPORT_FILE" ]; then
    cat "$REPORT_FILE"
else
    echo "（无问题）"
fi
rm -f "$REPORT_FILE"

echo
echo "=========================================="
echo "  审计结果: ERROR=$ERRORS  WARN=$WARNS  COMPAT=$COMPATS"
echo "=========================================="

if [ "$ERRORS" -gt 0 ]; then
    echo "❌ 存在 ERROR 级问题，禁止合入；先运行 apk-compat-fix.sh 或人工修复"
    exit 1
fi
echo "✅ 审计通过"
exit 0
