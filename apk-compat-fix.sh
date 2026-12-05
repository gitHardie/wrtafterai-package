#!/bin/bash
# ============================================================
# apk-compat-fix.sh — apk 兼容性自动修复（保守版）
#
# 安全原则（针对旧版会破坏双分支兼容代码的问题）：
#   1. 默认 dry-run，只输出将发生的 diff，不写入
#   2. 跳过"已兼容"文件：只要文件里出现 apk 分支（/usr/bin/apk、
#      /lib/apk/db、pkg_type、apk add 等），就整体跳过，绝不盲目替换
#   3. 跳过文档文件（*.md / *.txt）与注释行
#   4. --apply 前必须人工核对 dry-run 输出的 diff
#
# 用法:
#   bash apk-compat-fix.sh                 # dry-run，输出 diff 预览
#   bash apk-compat-fix.sh --apply         # 实际写入
#   bash apk-compat-fix.sh --apply <目录>  # 指定目录
# ============================================================

set -u

DRY=1
[ "${1:-}" = "--apply" ] && DRY=0
SCAN_ROOT="${2:-.}"
cd "$SCAN_ROOT" 2>/dev/null || { echo "错误: 目录不存在 $SCAN_ROOT"; exit 1; }

# 已兼容标志：出现任意一项即认为该文件已做 apk 适配，跳过
COMPAT_FLAG='/usr/bin/apk|/lib/apk/db|pkg_type|apk[[:space:]]+(add|del|info|update|upgrade|list)'

TARGETS=()
while IFS= read -r f; do
    case "$f" in
        ./apk-compat-*.sh|*/.git/*|*/.github/*) continue ;;
        *.md|*.txt|*.po|*.pot|*.mo|*.svg) continue ;;
    esac
    # 跳过已兼容文件，避免破坏 opkg/apk 双分支
    if grep -qE "$COMPAT_FLAG" "$f" 2>/dev/null; then
        continue
    fi
    TARGETS+=("$f")
done < <(find . -path ./.git -prune -o -type f \
    \( -name "Makefile" -o -name "*.sh" -o -name "*.lua" -o -name "*.htm" \
       -o -name "*.ut" -o -name "*.js" -o -name "*.json" -o -name "*.init" \
       -o -name "*.conf" -o -name "*uci-defaults" \) -print 2>/dev/null)

MODE="DRY-RUN（未写入，仅预览 diff）"
[ $DRY -eq 0 ] && MODE="已写入"

echo "=========================================="
echo "  apk 兼容自动修复  [$MODE]"
echo "  候选文件数: ${#TARGETS[@]}（已跳过兼容文件与文档）"
echo "=========================================="
echo

TOTAL=0

fix() { # $1=说明 $2=sed 表达式
    local desc="$1" expr="$2" f n
    for f in "${TARGETS[@]}"; do
        if [ $DRY -eq 1 ]; then
            n=$(diff -u "$f" <(sed -e "$expr" "$f" 2>/dev/null) 2>/dev/null | grep -c '^+' || true)
            # diff 的 +++ 头行要减掉
            [ "$n" -gt 0 ] && n=$((n - 1))
        else
            before=$(md5sum "$f" 2>/dev/null | cut -d' ' -f1)
            sed -i -e "$expr" "$f" 2>/dev/null
            after=$(md5sum "$f" 2>/dev/null | cut -d' ' -f1)
            n=0
            [ "$before" != "$after" ] && n=1
        fi
        if [ "${n:-0}" -gt 0 ] 2>/dev/null; then
            echo "  [修复] $desc → $f"
            if [ $DRY -eq 1 ]; then
                diff -u "$f" <(sed -e "$expr" "$f" 2>/dev/null) 2>/dev/null | sed -n '3,20p' | sed 's/^/        /'
            fi
            TOTAL=$((TOTAL + n))
        fi
    done
}

echo "[1/4] opkg 命令 → apk 命令"
fix "opkg install→apk add"      's/\bopkg[[:space:]]\+install\b/apk add/g'
fix "opkg remove→apk del"       's/\bopkg[[:space:]]\+remove\b/apk del/g'
fix "opkg update→apk update"    's/\bopkg[[:space:]]\+update\b/apk update/g'
fix "opkg upgrade→apk upgrade"  's/\bopkg[[:space:]]\+upgrade\b/apk upgrade/g'
echo

echo "[2/4] opkg 源文件路径 → apk 路径"
fix "distfeeds.conf" 's|/etc/opkg/distfeeds\.conf|/etc/apk/repositories.d/distfeeds.list|g'
fix "customfeeds.conf" 's|/etc/opkg/customfeeds\.conf|/etc/apk/repositories.d/customfeeds.list|g'
fix "opkg keys 目录" 's|/etc/opkg/keys|/etc/apk/keys|g'
echo

echo "[3/4] opkg 数据库路径 → apk db"
fix "/var/lib/opkg→/lib/apk/db" 's|/var/lib/opkg|/lib/apk/db|g'
echo

echo "[4/4] 包格式硬编码"
fix "PKG_EXT:=ipk→apk" 's/\(PKG_EXT[^:=]*:=\s*\)ipk/\1apk/g'
echo

echo "=========================================="
echo "  完成: 共命中 $TOTAL 处  [$MODE]"
echo "=========================================="
[ $DRY -eq 1 ] && echo "提示: 核对上方 diff 无误后，执行  bash apk-compat-fix.sh --apply"
echo "修复后运行: bash apk-compat-check.sh 复验"
exit 0
