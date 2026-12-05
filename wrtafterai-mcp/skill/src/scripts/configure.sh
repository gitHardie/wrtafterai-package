#!/bin/sh
# 生成 WrtAfterAI MCP 客户端配置片段
# 用法:
#   ./configure.sh [token] [endpoint] [platform]
#   platform: workbuddy | generic | claude-code
#   token 省略时交互式输入；endpoint 默认 http://wrt.afterai:8443/mcp

set -eu

TOKEN="${1:-}"
ENDPOINT="${2:-http://wrt.afterai:8443/mcp}"
PLATFORM="${3:-workbuddy}"

if [ -z "$TOKEN" ]; then
	printf 'token (在路由器 LuCI「MCP 授权」生成): '
	read -r TOKEN
fi

if [ -z "$TOKEN" ]; then
	echo "错误: token 不能为空" >&2
	exit 1
fi

case "$PLATFORM" in
	workbuddy|generic|claude-code) ;;
	*)
		echo "错误: platform 只能是 workbuddy / generic / claude-code" >&2
		exit 1
		;;
esac

# token 为 hex 串，这里仍做基础转义，避免手动粘贴时带入引号
esc() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
TOKEN="$(esc "$TOKEN")"
ENDPOINT="$(esc "$ENDPOINT")"

if [ "$PLATFORM" = "claude-code" ]; then
	cat <<EOF
{
  "mcpServers": {
    "wrtafterai": {
      "type": "http",
      "url": "$ENDPOINT",
      "headers": {
        "Authorization": "Bearer $TOKEN"
      }
    }
  }
}
EOF
else
	cat <<EOF
{
  "mcpServers": {
    "wrtafterai": {
      "url": "$ENDPOINT",
      "headers": {
        "Authorization": "Bearer $TOKEN"
      }
    }
  }
}
EOF
fi
