#!/bin/sh
# WrtAfterAI AI Gateway helper - 唯一可触碰 Docker/分区的后端。
# 只由 rpcd ucode 以固定参数调用；不做 apk add，不开放任意命令。
# 所有写操作是事务：预检 -> 备份 -> 执行 -> 健康检查 -> 失败回滚；watchdog 兜底。
set -u

CONF=/etc/config/wrtafterai-aigw
STATE=/tmp/wrtafterai-aigw
TXN=$STATE/txn
JOB=$STATE/job
TOKENS=$STATE/tokens
LOG=$STATE/helper.log
SETUP_STATUS=$STATE/setup-status
BACKUPS=/etc/wrtafterai/backup/aigw
TIMEOUT_DEPLOY=1800
TIMEOUT_PULL=600
RENAMED_BACKUP=""
FIREWALL_RULE="WrtAfterAI-AIGW-LAN"
FIREWALL_CREATED=0

mkdir -p "$STATE" "$BACKUPS" 2>/dev/null
chmod 700 "$STATE" "$BACKUPS" 2>/dev/null

log() { echo "$(date '+%F %T') $*" >> "$LOG"; logger -t wrtafterai-aigw "$*"; }

cfg() { uci -q get "$CONF.main.$1" 2>/dev/null || echo ""; }
cfg_set() { uci -q set "$CONF.main.$1=$2"; }
cfg_commit() { uci -q commit wrtafterai-aigw; }
docker_root() { uci -q get dockerd.globals.data_root 2>/dev/null || echo /opt/docker; }
lan_ip() {
	local v; v=$(cfg listen_ip)
	[ -n "$v" ] || v=$(uci -q get network.lan.ipaddr 2>/dev/null || echo 127.0.0.1)
	# uci 的 ipaddr 带 CIDR（如 192.168.31.100/24），拼 URL / 监听地址时必须去掉掩码
	echo "${v%%/*}"
}

# 返回 "挂载点 源 文件系统"：取包含目标路径的最长挂载点
mount_point_of() {
	awk -v p="$1" 'BEGIN{best="";bl=0;src="";fs=""} {
		if (index(p,$2)==1 && length($2)>bl) {best=$2;bl=length($2);src=$1;fs=$3}
	} END{print best, src, fs}' /proc/mounts
}
is_overlay_path() {
	local mp src fs
	set -- $(mount_point_of "$1"); mp=$1; src=${2:-}; fs=${3:-}
	case "$mp" in /|/overlay|/rom) return 0;; esac
	case "$src" in overlay*|overlayfs*|/dev/loop*|tmpfs|rootfs) return 0;; esac
	case "$fs" in overlay*|tmpfs) return 0;; esac
	return 1
}
docker_ready() { command -v docker >/dev/null 2>&1 && run_to 8 docker info >/dev/null 2>&1; }
port_busy() { netstat -tln 2>/dev/null | awk -v p=":$1" '$4 ~ p"$" {f=1} END{exit !f}'; }
# 有 HTTP 响应即视为就绪（不区分状态码，404/302 也算起来了）
http_ok() {
	if command -v curl >/dev/null 2>&1; then
		curl -s -m 3 -o /dev/null "$1" >/dev/null 2>&1
	else
		wget -q -T 3 -O /dev/null "$1" >/dev/null 2>&1
	fi
}
# New API 的初始化状态接口。端口按 -p LAN_IP:port 发布，必须用 LAN IP 访问，
# 127.0.0.1 未绑定，不能用它探测。结果缓存 10 秒，避免每次刷新都打容器。
# GET /api/setup 无认证；文档要求「同时检查 success 字段」，因此只有
# success=true 且带 data.status 才认定接口真正可用，不能只匹配 "status" 字样。
setup_api_url() {
	local p; p=$(cfg port); [ -n "$p" ] || p=3000
	echo "http://$(lan_ip):$p/api/setup"
}
setup_status_fields() {
	local f=$SETUP_STATUS k v
	for k in status available root_init database reason; do
		v=$(sed -n "s/^$k=//p" "$f" 2>/dev/null | head -1)
		# reason 为空就是"没有错误"，不能默认值 0，否则前端会显示莫名其妙的 "0"
		if [ "$k" = reason ]; then echo "reason=$v"; else echo "$k=${v:-0}"; fi
	done
}
# 单次实时探测，不写缓存。rc 0=拿到可信状态；非 0=不可用，同时输出 reason。
# out 由调用方传入，第一行写 key=value，reason 只写单行（用 | 分隔 key=value 行）。
setup_probe() {
	local out=$1 cstate resp compact st=0 ok=0 root=0 db="" reason=""
	cstate=$(container_state "$(cfg container)")
	if [ "$cstate" != running ]; then
		reason="网关容器未运行（当前状态：$cstate），无法读取初始化状态"
		write_kv "$out" "available=0" "status=0" "root_init=0" "database=unknown" "reason=$reason" >/dev/null 2>&1 || true
		return 1
	fi
	if ! command -v curl >/dev/null 2>&1; then
		reason="固件缺少 curl，无法读取网关初始化状态"
		write_kv "$out" "available=0" "status=0" "root_init=0" "database=unknown" "reason=$reason" >/dev/null 2>&1 || true
		return 1
	fi
	resp=$(curl -s -m 5 --noproxy '*' "$(setup_api_url)" 2>/dev/null || true)
	compact=$(printf '%s' "$resp" | tr -d ' \t\r\n')
	case "$compact" in
		*'"success":true'*)
			case "$compact" in
				*'"status"'*)
					ok=1
					case "$compact" in *'"status":true'*) st=1 ;; esac
					case "$compact" in *'"root_init":true'*) root=1 ;; esac
					db=$(printf '%s' "$compact" | sed -n 's/.*"database_type":"\([^"]*\)".*/\1/p' | head -1)
					;;
			esac
			;;
		*'"success":false'*)
			reason="网关接口返回业务失败（success=false），未返回可信初始化状态"
			;;
		esac
	if [ "$ok" != 1 ]; then
		[ -n "$reason" ] || reason="镜像未返回 /api/setup 状态：可能服务尚未就绪，或该镜像版本较旧"
		write_kv "$out" "available=0" "status=0" "root_init=0" "database=unknown" "reason=$reason" >/dev/null 2>&1 || true
		return 1
	fi
	case "$db" in ''|*[!a-zA-Z0-9_-]*) db=unknown ;; esac
	write_kv "$out" "available=1" "status=$st" "root_init=$root" "database=$db" "reason=" >/dev/null 2>&1 || true
	return 0
}
do_setup_status() {
	local now ts probe="$STATE/setup-probe.tmp" avail=0 st=0 root=0 db=unknown reason=""
	now=$(date +%s)
	if [ -f "$SETUP_STATUS" ]; then
		ts=$(sed -n 's/^ts=//p' "$SETUP_STATUS" | head -1)
		if [ -n "$ts" ] && [ $((now - ts)) -lt 10 ]; then
			setup_status_fields; return 0
		fi
	fi
	if setup_probe "$probe"; then
		avail=$(sed -n 's/^available=//p' "$probe" | head -1)
		st=$(sed -n 's/^status=//p' "$probe" | head -1)
		root=$(sed -n 's/^root_init=//p' "$probe" | head -1)
		db=$(sed -n 's/^database=//p' "$probe" | head -1)
	else
		reason=$(sed -n 's/^reason=//p' "$probe" | head -1)
	fi
	write_kv "$SETUP_STATUS" "ts=$now" "status=${st:-0}" "available=${avail:-0}" \
		"root_init=${root:-0}" "database=${db:-unknown}" "reason=${reason:-}" >/dev/null 2>&1 || true
	rm -f "$probe" >/dev/null 2>&1 || true
	setup_status_fields
}

# docker inspect 对「不存在的容器」在不同版本里输出位置与退出码不一致：
# 有的把错误写进 stdout，``|| echo absent`` 就变成 "错误文本\nabsent"，判定为「容器存在」。
# 存在性一律以 docker ps -a 的名字列表为准，别的方法只用来取状态。
container_exists() {
	case "${1:-}" in ''|*[!a-zA-Z0-9_.-]*) return 1 ;; esac
	docker ps -a --format '{{.Names}}' 2>/dev/null | grep -Fxq "$1"
}
container_state() {
	local s
	container_exists "${1:-}" || { echo absent; return 0; }
	s=$(docker inspect -f '{{.State.Status}}' "$1" 2>/dev/null | head -1)
	echo "${s:-unknown}"
}

# Docker 的 -p 已完成 DNAT；OpenWrt fw4 仍需要允许 LAN 流量进入 docker 区域。
# 只维护本插件命名的一条窄规则，不新增 lan→docker 的整体 forwarding，也不碰 WAN。
firewall_rule_section() {
	uci -q show firewall 2>/dev/null | sed -n "s/^firewall\.\([^.=]*\)\.name='$FIREWALL_RULE'$/\1/p" | head -1
}
firewall_rule_ok() {
	local sec port
	sec=$(firewall_rule_section)
	[ -n "$sec" ] || return 1
	port=$(cfg port); [ -n "$port" ] || port=3000
	[ "$(uci -q get "firewall.$sec.src" 2>/dev/null)" = lan ] || return 1
	[ "$(uci -q get "firewall.$sec.dest" 2>/dev/null)" = docker ] || return 1
	[ "$(uci -q get "firewall.$sec.proto" 2>/dev/null)" = tcp ] || return 1
	[ "$(uci -q get "firewall.$sec.dest_port" 2>/dev/null)" = "$port" ] || return 1
	[ "$(uci -q get "firewall.$sec.target" 2>/dev/null)" = ACCEPT ] || return 1
	[ "$(uci -q get "firewall.$sec.family" 2>/dev/null)" = ipv4 ] || return 1
	return 0
}
ensure_firewall_rule() {
	local sec port old_port
	FIREWALL_CREATED=0
	port=$(cfg port); [ -n "$port" ] || port=3000
	uci -q get firewall.docker >/dev/null 2>&1 || { echo "Docker 防火墙区域不存在，请先启动 Docker"; return 1; }
	if firewall_rule_ok; then
		sec=$(firewall_rule_section)
		cfg_set firewall_section "$sec"; cfg_commit
		return 0
	fi
	sec=$(firewall_rule_section)
	if [ -n "$sec" ]; then
		# 同名规则若由本插件创建（UCI 有记录），端口变更属于正常更新；
		# 没有记录的同名规则按人工配置处理，绝不覆盖。
		if [ "$sec" != "$(cfg firewall_section)" ]; then
			echo "已有同名规则 $FIREWALL_RULE，但参数与本网关不一致；为免覆盖人工配置已停止"
			return 1
		fi
		old_port=$(uci -q get "firewall.$sec.dest_port" 2>/dev/null)
		uci -q set "firewall.$sec.name=$FIREWALL_RULE"
		uci -q set "firewall.$sec.src=lan"
		uci -q set "firewall.$sec.dest=docker"
		uci -q set "firewall.$sec.proto=tcp"
		uci -q set "firewall.$sec.dest_port=$port"
		uci -q set "firewall.$sec.target=ACCEPT"
		uci -q set "firewall.$sec.family=ipv4"
		if ! uci -q commit firewall; then
			[ -n "$old_port" ] && uci -q set "firewall.$sec.dest_port=$old_port"
			uci -q commit firewall
			echo "防火墙规则保存失败"
			return 1
		fi
		if ! /etc/init.d/firewall reload >/dev/null 2>&1; then
			[ -n "$old_port" ] && uci -q set "firewall.$sec.dest_port=$old_port"
			uci -q commit firewall
			/etc/init.d/firewall reload >/dev/null 2>&1 || true
			echo "防火墙规则重载失败，已恢复原端口 ${old_port:-未知}"
			return 1
		fi
		cfg_set firewall_section "$sec"; cfg_commit
		log "firewall rule updated: lan -> docker tcp/$port (was ${old_port:-unknown})"
		return 0
	fi
	sec=$(uci -q add firewall rule 2>/dev/null) || { echo "无法创建防火墙规则"; return 1; }
	[ -n "$sec" ] || { echo "无法创建防火墙规则"; return 1; }
	uci -q set "firewall.$sec.name=$FIREWALL_RULE"
	uci -q set "firewall.$sec.src=lan"
	uci -q set "firewall.$sec.dest=docker"
	uci -q set "firewall.$sec.proto=tcp"
	uci -q set "firewall.$sec.dest_port=$port"
	uci -q set "firewall.$sec.target=ACCEPT"
	uci -q set "firewall.$sec.family=ipv4"
	uci -q commit firewall || { uci -q delete "firewall.$sec"; echo "防火墙规则保存失败"; return 1; }
	cfg_set firewall_section "$sec"; cfg_commit
	if ! /etc/init.d/firewall reload >/dev/null 2>&1; then
		uci -q delete "firewall.$sec"
		uci -q delete "$CONF.main.firewall_section" 2>/dev/null || true
		uci -q commit firewall; cfg_commit
		echo "防火墙规则重载失败，已撤销本次新增规则"
		return 1
	fi
	FIREWALL_CREATED=1
	log "firewall rule ready: lan -> docker tcp/$port"
	return 0
}
remove_firewall_rule() {
	local sec
	sec=$(cfg firewall_section)
	[ -n "$sec" ] || sec=$(firewall_rule_section)
	[ -n "$sec" ] || return 0
	[ "$(uci -q get "firewall.$sec.name" 2>/dev/null)" = "$FIREWALL_RULE" ] || return 0
	uci -q delete "firewall.$sec"
	uci -q delete "$CONF.main.firewall_section" 2>/dev/null || true
	uci -q commit firewall
	cfg_commit
	/etc/init.d/firewall reload >/dev/null 2>&1 || true
	log "firewall rule removed: $FIREWALL_RULE"
}

write_kv() { # $1=file, 其余 key=value
	local f=$1; shift
	( for kv in "$@"; do echo "$kv"; done ) > "$f"
	chmod 600 "$f"
}
short_err() { # 把命令输出压成单行，供 job_error 安全透传
	tr '\r\n' '  ' < "$1" 2>/dev/null | tr -s ' ' | cut -c1-300
}

# 带超时执行：$1=秒，其余为命令。
# 本固件的 BusyBox 没有编入 timeout applet（CONFIG_BUSYBOX_DEFAULT_TIMEOUT 未启用），
# 也没有 coreutils-timeout，直接调用会得到 "timeout: not found"。
# 这里用后台执行 + 看门狗自实现：超时先 TERM，1 秒后 KILL。
run_to() {
	local secs=$1 cmd_pid wd_pid rc
	shift
	"$@" &
	cmd_pid=$!
	(
		i=0
		while [ "$i" -lt "$secs" ]; do
			sleep 1
			kill -0 "$cmd_pid" 2>/dev/null || exit 0
			i=$((i + 1))
		done
		kill -TERM "$cmd_pid" 2>/dev/null
		sleep 1
		kill -KILL "$cmd_pid" 2>/dev/null
	) >/dev/null 2>&1 &
	wd_pid=$!
	# 子进程被信号杀死时 ash 会往 stderr 打一行 "Terminated"，这里吞掉，
	# 避免污染调用方的日志文件与失败原因
	wait "$cmd_pid" 2>/dev/null
	rc=$?
	kill -TERM "$wd_pid" 2>/dev/null
	wait "$wd_pid" 2>/dev/null
	return "$rc"
}

local_proxy() { # 本机可用的 HTTP 代理（OpenClash 等）-> http://127.0.0.1:端口；没有则返回 1
	local p
	for p in "$(uci -q get openclash.config.mixed_port 2>/dev/null)" \
	         "$(uci -q get openclash.config.http_port 2>/dev/null)" 7893 7890; do
		[ -n "$p" ] || continue
		netstat -tln 2>/dev/null | awk -v q=":$p" '$4 ~ q"$" {f=1} END{exit !f}' || continue
		echo "http://127.0.0.1:$p"
		return 0
	done
	return 1
}
job_set() {
	local stage=$1 start="" a given=""
	shift
	for a in "$@"; do case "$a" in start=*) given=1 ;; esac; done
	if [ -z "$given" ]; then
		case "$stage" in
		queued) start=$(date +%s) ;;  # 新任务：重置计时，避免沿用上一次的 start
		*) [ -f "$JOB" ] && start=$(sed -n 's/^start=//p' "$JOB" 2>/dev/null | head -1) ;;
		esac
	fi
	if [ -n "$start" ]; then
		write_kv "$JOB" "stage=$stage" "ts=$(date +%s)" "start=$start" "$@"
	else
		write_kv "$JOB" "stage=$stage" "ts=$(date +%s)" "$@"
	fi
}
txn_set() { write_kv "$TXN" "$@"; }
txn_get() { [ -f "$TXN" ] && sed -n "s/^$1=//p" "$TXN" | head -1; }

backup_conf() {
	local tag=$1 d="$BACKUPS/$1"
	mkdir -p "$d"; chmod 700 "$d"
	for f in wrtafterai-aigw dockerd fstab dhcp; do
		[ -f "/etc/config/$f" ] && cp "/etc/config/$f" "$d/$f"
	done
	local c; c=$(cfg container)
	[ -n "$c" ] && docker inspect "$c" > "$d/container.json" 2>/dev/null
	echo "$d"
}
restore_conf() {
	local d=$1
	[ -d "$d" ] || return 0
	for f in wrtafterai-aigw dockerd fstab dhcp; do
		[ -f "$d/$f" ] && cp "$d/$f" "/etc/config/$f"
	done
}

# ---- 回滚：只动 Docker 容器与自有/相关 UCI 配置，绝不碰网络/防火墙/系统分区 ----
# 把现有容器改名保留（失败可原样恢复）。
# 关键点：容器「不存在」是正常情况（首次部署/上次已回滚），不能算失败；
# 判空只认 docker ps -a 的名字列表，改名结果里出现 No such container 也按跳过处理。
backup_container() { # $1=容器名；结果写入 RENAMED_BACKUP
	local c=${1:-} err old
	RENAMED_BACKUP=""
	if ! container_exists "$c"; then
		log "SKIP docker rename: $c 不存在（首次部署或已清理）"
		return 0
	fi
	# 以前失败遗留的备份容器会占住名字，是改名冲突的常见原因，先清掉
	for old in $(docker ps -a --format '{{.Names}}' 2>/dev/null | grep -F "$c-wa-backup-"); do
		docker rm -f "$old" >/dev/null 2>&1 && log "removed stale backup container $old"
	done
	RENAMED_BACKUP="${c}-wa-backup-$(date +%s)"
	log "CMD docker rename $c $RENAMED_BACKUP"
	if err=$(docker rename "$c" "$RENAMED_BACKUP" 2>&1); then
		log "OK docker rename $c -> $RENAMED_BACKUP"
		return 0
	fi
	err=${err%.}
	case "$err" in
	*"No such container"*)
		# 判空与改名之间容器消失（前一次回滚/人工删除），改名是空操作，继续部署
		log "SKIP docker rename: $c 在改名时已不存在"
		RENAMED_BACKUP=""
		return 0 ;;
	esac
	log "FAIL docker rename: $err"
	rollback "旧容器改名失败：${err:-无输出}。当前容器：$(docker ps -a --format '{{.Names}}={{.Status}}' 2>/dev/null | tr '\n' ' ')"
	return 1
}

rollback() {
	local reason=${1:-unknown} d c backup_name
	d=$(txn_get backup_dir)
	[ -n "$d" ] || d=$(ls -1t "$BACKUPS" 2>/dev/null | head -1)
	log "ROLLBACK start: $reason (backup=$d)"
	job_set rollback "error=$reason"
	c=$(cfg container)
	if [ "$(txn_get new_container_created)" = "1" ] && [ -n "$c" ]; then
		docker rm -f "$c" >/dev/null 2>&1 || true
	fi
	backup_name=$(txn_get backup_name)
	if [ -n "$backup_name" ]; then
		docker rm -f "$c" >/dev/null 2>&1 || true
		docker rename "$backup_name" "$c" >/dev/null 2>&1 || true
		docker start "$c" >/dev/null 2>&1 || true
	fi
	# 只撤销本次事务新增的窄规则；已存在且参数正确的规则不动。
	[ "$(txn_get firewall_created)" = "1" ] && remove_firewall_rule
	[ -n "$d" ] && restore_conf "$d"
	[ "$(txn_get kind)" = "storage" ] && /etc/init.d/dockerd restart >/dev/null 2>&1 || true
	rm -f "$TXN"
	job_set failed "error=$reason"
	log "ROLLBACK done"
}

# ---- 状态（只读） ----
# 拉取/启动阶段把 docker 自己的最后一行输出透出去，让等待过程有真实反馈
job_hint() {
	local f=""
	case "${1:-}" in
		pulling) f=$STATE/deploy-pull.log ;;
		pulling_proxy) f=$STATE/deploy-pull-proxy.log ;;
		starting) f=$STATE/deploy-run.log ;;
		health_check) f=$STATE/deploy-health.log ;;
		*) return 0 ;;
	esac
	[ -f "$f" ] || return 0
	tr '\r' '\n' < "$f" 2>/dev/null | sed -n '/[^[:space:]]/p' | tail -1 | cut -c1-120
}
do_status() {
	local ip port root mount c st job_stage secret=0 mp
	local cip="" cports="" cimage="" cstatus="" crestart=""
	ip=$(lan_ip); port=$(cfg port); [ -n "$port" ] || port=3000
	root=$(docker_root); mount=$(cfg data_mount); c=$(cfg container)
	st=$(container_state "$c")
	if container_exists "$c"; then
		cip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$c" 2>/dev/null | tr ' ' ',' | sed 's/,$//')
		cports=$(docker port "$c" 2>/dev/null | tr '\n' ';' | sed 's/;$//')
		cimage=$(docker inspect -f '{{.Config.Image}}' "$c" 2>/dev/null | head -1)
		cstatus=$(docker ps -a --filter "name=^/${c}$" --format '{{.Status}}' 2>/dev/null | head -1)
		crestart=$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$c" 2>/dev/null | head -1)
	fi
	[ -s "$root/wa-secrets/session.secret" ] 2>/dev/null && secret=1
	mp=$(mount_point_of "$root" | awk '{print $1}')
	echo "docker_installed=$(command -v docker >/dev/null 2>&1 && echo 1 || echo 0)"
	echo "docker_running=$(pidof dockerd >/dev/null 2>&1 && echo 1 || echo 0)"
	echo "docker_data_root=$root"
	echo "data_mount=$mount"
	echo "data_mountpoint=$mp"
	echo "data_on_overlay=$(is_overlay_path "$root" && echo 1 || echo 0)"
	echo "data_dir_exists=$([ -d "$root" ] && echo 1 || echo 0)"
	echo "listen_ip=$ip"
	echo "port=$port"
	echo "image=$(cfg image)"
	echo "container=$c"
	echo "container_state=$st"
	echo "container_ip=$cip"
	echo "container_ports=$cports"
	echo "container_image=$cimage"
	echo "container_status=$cstatus"
	echo "container_restart=$crestart"
	echo "firewall_rule=$(firewall_rule_ok && echo 1 || echo 0)"
	echo "base_url=http://$ip:$port/v1"
	echo "admin_url=http://$ip:$port"
	echo "secret_set=$secret"
	echo "enabled=$(cfg enabled)"
	echo "hostname=$(cfg hostname)"
	echo "access_confirmed=$(cfg access_confirmed)"
	# 初始化状态只读缓存字段，不在此处发起 HTTP；前端按需调用 setup_status 刷新。
	echo "setup_status=$(sed -n 's/^status=//p' "$SETUP_STATUS" 2>/dev/null | head -1)"
	# 深度探测（端口监听 / HTTP 200）按需在 access_check 中执行，status 不做网络探测以免拖慢页面
	echo "txn_stage=$(txn_get stage)"
	if [ -f "$JOB" ]; then
		job_stage=$(sed -n 's/^stage=//p' "$JOB" | head -1)
		echo "job_stage=$job_stage"
		echo "job_error=$(sed -n 's/^error=//p' "$JOB" | head -1)"
		echo "job_ts=$(sed -n 's/^ts=//p' "$JOB" | head -1)"
		echo "job_start=$(sed -n 's/^start=//p' "$JOB" | head -1)"
		echo "job_hint=$(job_hint "$job_stage")"
	else
		echo "job_stage=none"; echo "job_error="; echo "job_ts=0"
		echo "job_start=0"; echo "job_hint="
	fi
}

# ---- 容器日志：只读当前网关容器，不跳转到系统日志 ----
do_container_logs() {
	local tail=${1:-120} c out i=0 line
	case "$tail" in ''|*[!0-9]*) echo "error=日志条数必须是数字"; return 1;; esac
	[ "$tail" -ge 1 ] && [ "$tail" -le 300 ] || tail=120
	c=$(cfg container)
	[ -n "$c" ] || { echo "error=容器名未配置"; return 1; }
	container_exists "$c" || { echo "error=容器不存在：$c"; return 1; }
	out="$STATE/container-logs.read"
	if ! run_to 8 docker logs --tail "$tail" --timestamps "$c" >"$out" 2>&1; then
		echo "error=读取容器日志失败：$(short_err "$out")"
		return 1
	fi
	while IFS= read -r line; do
		i=$((i + 1))
		echo "log_$(printf '%03d' "$i")=$(printf '%s' "$line" | cut -c1-2000)"
	done < "$out"
	[ "$i" -gt 0 ] || echo "log_01=（暂无日志）"
	return 0
}

# ---- 容器常用操作：只允许 start / stop / restart，数据卷始终保留 ----
run_container_action() {
	local action=$1 c out rc
	case "$action" in start|stop|restart) ;; *) echo "error=不支持的容器操作"; return 1;; esac
	c=$(cfg container)
	[ -n "$c" ] || { echo "error=容器名未配置"; return 1; }
	container_exists "$c" || { echo "error=容器不存在：$c"; return 1; }
	out="$STATE/container-action.read"
	run_to 30 docker "$action" "$c" >"$out" 2>&1; rc=$?
	if [ "$rc" -ne 0 ]; then
		echo "error=容器操作失败：$(short_err "$out")"
		return 1
	fi
	echo "success=1"
	echo "action=$action"
	return 0
}

# ---- 只读诊断：给向导展示最近失败原因、可执行命令与 helper 事务日志 ----
do_diagnostics() {
	local i=0 line
	echo "job_stage=$(sed -n 's/^stage=//p' "$JOB" 2>/dev/null | head -1)"
	echo "job_error=$(sed -n 's/^error=//p' "$JOB" 2>/dev/null | head -1)"
	echo "image=$(cfg image)"
	echo "container=$(cfg container)"
	echo "port=$(cfg port)"
	echo "listen_ip=$(lan_ip)"
	echo "docker_root=$(docker_root)"
	echo "cmd_pull=docker pull $(cfg image)"
	echo "cmd_logs=docker logs --tail 50 $(cfg container)"
	echo "cmd_inspect=docker inspect $(cfg container)"
	echo "cmd_health=docker ps --filter name=$(cfg container)"
	[ -f "$LOG" ] || return 0
	tail -n 24 "$LOG" 2>/dev/null | while IFS= read -r line; do
		i=$((i + 1))
		echo "log_$(printf '%02d' "$i")=$line"
	done
}

# ---- 候选数据分区（只读） ----
do_candidates() {
	local dev size mounted fstype name data_mnt pk disk sysd is_sysdisk removable rotational has_fs label
	data_mnt=$(cfg data_mount)
	sysd=$(sys_disk 2>/dev/null) || sysd=""
	# /proc/partitions: major minor blocks name
	awk 'NR>2 && $4 !~ /^(loop|ram|dm-|zram)/ {print $4, $3}' /proc/partitions | while read -r name blocks; do
		dev=/dev/$name
		size=$((blocks / 1024 / 1024))G
		[ "$((blocks / 1024 / 1024))" -lt 8 ] && continue
		# 整盘设备（/sys/block/<name> 存在）绝不入候选：格式化会摧毁其上所有分区与系统
		[ -d "/sys/block/$name" ] && continue
		# 已挂载的分区（含当前系统 root/overlay 与独立数据分区）不可选
		mounted=$(awk -v d="$dev" '$1==d {print $2; exit}' /proc/mounts)
		[ -n "$mounted" ] && continue
		# swap 分区不可选
		grep -q "^$dev " /proc/swaps 2>/dev/null && continue
		fstype=$(block info "$dev" 2>/dev/null | sed -n 's/.*TYPE="\([^"]*\)".*/\1/p')
		[ -z "$fstype" ] && fstype=none
		has_fs=0; [ "$fstype" != "none" ] && has_fs=1
		pk=$(lsblk -nrpo PKNAME "$dev" 2>/dev/null | head -1)
		pk=${pk#/dev/}
		disk=""; [ -n "$pk" ] && disk="/dev/$pk"
		is_sysdisk=0; [ -n "$disk" ] && [ "$disk" = "$sysd" ] && is_sysdisk=1
		removable=0; [ -n "$pk" ] && [ -r "/sys/block/$pk/removable" ] && removable=$(cat "/sys/block/$pk/removable" 2>/dev/null || echo 0)
		rotational=1; [ -n "$pk" ] && [ -r "/sys/block/$pk/queue/rotational" ] && rotational=$(cat "/sys/block/$pk/queue/rotational" 2>/dev/null || echo 1)
		label=$(blkid -s LABEL -o value "$dev" 2>/dev/null | tr '|' '_')
		echo "dev=$dev|size=$size|fstype=$fstype|mounted=0|disk=$disk|is_sysdisk=$is_sysdisk|removable=$removable|rotational=$rotational|has_fs=$has_fs|label=$label"
	done
}

# ---- 系统盘尾部未分配空间（供"应用推荐方案"展示依据；必要时用 parted -f 修复 GPT 元数据） ----
# 与 firstboot-data.sh 的 find_sysdisk / free_tail 保持同一判定口径
sys_disk() {
	local mp src d
	# /overlay 在 x86 镜像上是 loop 设备，不能作为系统盘来源；优先从 /boot、/rom 反查。
	for mp in /boot /rom /overlay /; do
		src=$(awk -v m="$mp" '$2 == m { print $1; exit }' /proc/mounts)
		case "$src" in /dev/*) ;; *) continue ;; esac
		d=$(lsblk -nrpo PKNAME "$src" 2>/dev/null | head -1)
		[ -n "$d" ] || continue
		d=${d#/dev/}
		[ -d "/sys/block/$d" ] || continue
		echo "/dev/$d"
		return 0
	done
	return 1
}

do_free_tail() {
	local disk tail sectors size_mb
	disk=$(sys_disk 2>/dev/null) || disk=""
	echo "disk=$disk"
	if [ -z "$disk" ] || [ ! -b "$disk" ]; then
		echo "free_gb=0"; echo "free_ok=0"; return 0
	fi
	tail=$(parted -s -f "$disk" unit s print free 2>/dev/null |
		awk '/Free Space/ { s=$1; z=$3 } END { if (z != "") { gsub(/s$/, "", s); gsub(/s$/, "", z); print s, z } }')
	sectors=$(echo "$tail" | awk '{print $2}')
	if [ -z "$sectors" ]; then
		echo "free_gb=0"; echo "free_ok=0"; return 0
	fi
	size_mb=$(( sectors * 512 / 1048576 ))
	echo "free_gb=$(( size_mb / 1024 ))"
	[ "$size_mb" -ge 8192 ] && echo "free_ok=1" || echo "free_ok=0"
}

# ---- 干跑预览 + 二次确认 token ----
do_preview() {
	local kind=$1 dev=${2:-} fstype=${3:-} mount=${4:-} action=${5:-} token
	case "$kind" in storage|auto_storage|deploy|undeploy|rollback|container_action|fix_firewall|setup_init) ;; *) echo "error=unknown preview kind"; return 1;; esac
	if [ "$kind" = container_action ]; then
		case "$action" in start|stop|restart) ;; *) echo "error=不支持的容器操作"; return 1;; esac
	fi
	case "$kind" in
		storage)
			case "$dev" in /dev/[a-zA-Z0-9]*) ;; *) echo "error=非法设备"; return 1;; esac
			case "$fstype" in f2fs|ext4) ;; *) echo "error=文件系统只能是 f2fs/ext4"; return 1;; esac
			case "$mount" in /mnt/[a-zA-Z0-9_-]*) ;; *) echo "error=挂载点须在 /mnt 下"; return 1;; esac
			do_candidates | grep -q "^dev=$dev|" || { echo "error=设备不在可用候选列表中（可能已挂载或小于 8G）"; return 1; }
			;;
	esac
	# 固件 BusyBox 未启用 od applet，不能依赖 od 生成令牌。
	# Linux 随机 UUID 提供 128 位随机性，去连字符后取 96 位作为一次性令牌。
	token=$(cat /proc/sys/kernel/random/uuid | tr -d '-' | cut -c1-24)
	case "$token" in ''|*[!0-9a-f]*) echo "error=无法生成有效的确认令牌"; return 1;; esac
	[ "${#token}" -eq 24 ] || { echo "error=无法生成有效的确认令牌"; return 1; }
	mkdir -p "$TOKENS"; chmod 700 "$TOKENS"
	write_kv "$TOKENS/$token" "kind=$kind" "ts=$(date +%s)" || { echo "error=无法保存确认令牌"; return 1; }
	echo "confirm_token=$token"
	echo "kind=$kind"
	case "$kind" in
		auto_storage)
			echo "line1=检测系统盘尾部的未分配空间（不足 8G 时停止，不改动已有分区）"
			echo "line2=新建 WRTAFTERAI-DATA 分区，格式化为 f2fs（失败回退 ext4）"
			echo "line3=挂载到 /mnt/data，写入 fstab，并把 Docker 数据目录指向 /mnt/data/docker"
			echo "line4=已有 /mnt/data 或带标签数据分区时直接复用，不会重复建分区"
			echo "line5=不修改网络、防火墙、4G 系统分区与 /boot" ;;
		storage)
			local info sz dk curfs
			info=$(do_candidates | grep "^dev=$dev|" | head -1)
			sz=$(printf '%s' "$info" | sed -n 's/.*size=\([^|]*\).*/\1/p')
			dk=$(printf '%s' "$info" | sed -n 's/.*disk=\([^|]*\).*/\1/p')
			curfs=$(printf '%s' "$info" | sed -n 's/.*fstype=\([^|]*\).*/\1/p')
			echo "line1=将清空设备 $dev（容量 ${sz:-未知} · 所在磁盘 ${dk:-未知} · 现有文件系统 ${curfs:-无}）上的全部数据，并格式化为 $fstype；数据不可恢复"
			echo "line2=挂载到 $mount，写入 /etc/config/fstab"
			echo "line3=把 Docker 数据目录改为 $mount/docker（当前 $(docker_root)）"
			echo "line4=重启 dockerd；失败会自动回滚（仅恢复 UCI/fstab/dockerd 配置，不恢复被格式化的数据）"
			echo "line5=不会修改网络、防火墙、系统分区与其他 UCI 配置"
			;;
		deploy)
			echo "line1=拉取镜像 $(cfg image)"
			echo "line2=启动容器 $(cfg container)，端口 $(lan_ip):$(cfg port) 仅监听 LAN"
			echo "line3=自动添加 LAN → Docker 的 TCP $(cfg port) 窄放行规则，不开放 WAN"
			echo "line4=数据卷写入 $(docker_root)/newapi（独立分区）"
			echo "line5=生成会话密钥并保存到 0600 文件"
			echo "line6=健康检查失败则删除新容器、恢复原容器并撤销本次新增规则" ;;
		container_action)
			case "$action" in
				start) echo "line1=启动容器 $(cfg container)，数据卷与网络配置保持不变" ;;
				stop) echo "line1=停止容器 $(cfg container)，数据卷与网络配置保持不变" ;;
				restart) echo "line1=重启容器 $(cfg container)，期间网关短暂不可用" ;;
			esac
			echo "line2=仅操作本网关容器，不停止 dockerd，不影响路由器网络" ;;
		fix_firewall)
			echo "line1=写入一条 LAN → Docker 的 TCP $(cfg port) 窄放行规则，仅允许局域网访问网关端口"
			echo "line2=不开放 WAN，不改动容器、数据卷与其它防火墙规则"
			echo "line3=若已存在同端口的正确规则则直接复用，不重复添加" ;;
		setup_init)
			echo "line1=调用网关自带的初始化接口，创建管理员账号并写入使用模式"
			echo "line2=仅在本次请求中发送密码，路由器不保存密码、日志中也看不到"
			echo "line3=提交前会读取网关真实状态；读不到状态或检测到半初始化时会拒绝执行"
			echo "line4=成功后回读 /api/setup 由网关确认，状态未确认不会标记为完成" ;;
		undeploy) echo "line1=停止并删除容器 $(cfg container)，数据卷保留" ;;
		rollback) echo "line1=回滚未完成的事务并恢复备份" ;;
	esac
}

check_token() { # $1=kind $2=token
	local f="$TOKENS/$2" ts now
	case "$2" in "") echo "error=缺少二次确认"; return 1;; *) ;; esac
	[ -f "$f" ] || { echo "error=确认已失效，请重新预览"; return 1; }
	grep -q "^kind=$1$" "$f" || { echo "error=确认与操作不符"; return 1; }
	ts=$(sed -n 's/^ts=//p' "$f" | head -1); now=$(date +%s)
	[ $((now - ts)) -le 300 ] || { rm -f "$f"; echo "error=确认已过期（5 分钟）"; return 1; }
	rm -f "$f"
	return 0
}

# ---- 存储事务 ----
run_storage() {
	local dev=$1 fstype=$2 mount=$3 d root
	dev=$(printf '%s' "$dev" | tr -d ' \r\n')
	case "$dev" in /dev/[a-zA-Z0-9]*) ;; *) job_set failed "error=非法设备"; return 1;; esac
	case "$fstype" in f2fs|ext4) ;; *) job_set failed "error=文件系统只能是 f2fs/ext4"; return 1;; esac
	case "$mount" in /mnt/[a-zA-Z0-9_-]*) ;; *) job_set failed "error=非法挂载点"; return 1;; esac
	do_candidates | grep -q "^dev=$dev|" || { job_set failed "error=设备已挂载或不再可用"; return 1; }

	d=$(backup_conf "$(date +%Y%m%d-%H%M%S)-storage")
	txn_set "stage=storage_started" "kind=storage" "backup_dir=$d" "dev=$dev" "mount=$mount" "ts=$(date +%s)"
	job_set formatting

	if [ "$fstype" = f2fs ]; then mkfs.f2fs -f "$dev" >/dev/null 2>&1
	else mkfs.ext4 -F "$dev" >/dev/null 2>&1; fi || { rollback "格式化失败"; return 1; }

	mkdir -p "$mount"
	# fstab 挂载项：只增不删，避免影响用户已有挂载。
	# 用 UUID 而非 /dev/sdX1：多盘/热插拔时设备名会漂移，按名字挂载会挂错盘。
	local sec uuid fstab_dev
	uuid=$(blkid -s UUID -o value "$dev" 2>/dev/null)
	fstab_dev="$dev"
	[ -n "$uuid" ] && fstab_dev="UUID=$uuid"
	sec=$(uci -q add fstab mount)
	uci -q batch <<-EOF
		set fstab.$sec.target='$mount'
		set fstab.$sec.device='$fstab_dev'
		set fstab.$sec.fstype='$fstype'
		set fstab.$sec.options='rw,noatime'
		set fstab.$sec.enabled='1'
		set fstab.$sec.enabled_fsck='0'
	EOF
	uci -q commit fstab
	txn_set "stage=storage_fstab" "kind=storage" "backup_dir=$d" "dev=$dev" "mount=$mount" "fstab_section=$sec" "ts=$(date +%s)"
	job_set mounting
	block mount >/dev/null 2>&1 || mount -t "$fstype" "$dev" "$mount" >/dev/null 2>&1 || { rollback "挂载失败"; return 1; }
	is_overlay_path "$mount" && { rollback "挂载点仍在 overlay 上"; return 1; }

	# 热插拔/block 会把分区额外挂到 /mnt/<设备名>，与正式挂载点重复：只保留正式那个。
	# 只处理这一个已知位置，不碰用户自己建的挂载点。
	local mp="/mnt/${dev##*/}"
	if [ "$mp" != "$mount" ] && [ "$(awk -v m="$mp" '$2 == m { print $1; exit }' /proc/mounts)" = "$dev" ]; then
		umount -l "$mp" >/dev/null 2>&1 && log "unmounted duplicate mount $mp"
	fi
	# docker 目录必须是普通子目录；历史配置若把整块分区挂到了 <mount>/docker，这里摘掉，
	# 让该分区的空间回到 <mount> 顶层，用户可以自由建文件夹。
	if [ "$(awk -v m="$mount/docker" '$2 == m { print $1; exit }' /proc/mounts)" = "$dev" ]; then
		umount -l "$mount/docker" >/dev/null 2>&1 && log "detached legacy mount $mount/docker"
	fi
	chmod 755 "$mount" 2>/dev/null

	root="$mount/docker"
	# 挂载点本身就叫 docker 时直接用它，避免出现 docker/docker
	[ "${mount##*/}" = docker ] && root="$mount"
	mkdir -p "$root" "$root/wa-secrets" "$root/wa-backups" "$root/newapi"
	chmod 700 "$root/wa-secrets"
	uci -q set dockerd.globals.data_root="$root"
	uci -q commit dockerd
	cfg_set data_mount "$mount"; cfg_set data_root "$root"; cfg_commit
	txn_set "stage=storage_dockerd" "kind=storage" "backup_dir=$d" "dev=$dev" "mount=$mount" "fstab_section=$sec" "ts=$(date +%s)"
	job_set restarting_docker
	/etc/init.d/dockerd restart >/dev/null 2>&1
	local i=0
	while [ $i -lt 30 ]; do docker_ready && break; sleep 1; i=$((i+1)); done
	docker_ready || { rollback "dockerd 重启后不可用"; return 1; }
	is_overlay_path "$(docker_root)" && { rollback "Docker 数据目录仍在 overlay 上"; return 1; }
	rm -f "$TXN"
	job_set ready
	log "storage ready: $mount -> $root"
	return 0
}

# ---- 部署事务 ----
run_deploy() {
	local ip port c image root secret d backup_name="" i detail out pull_ok proxy old err
	ip=$(lan_ip); port=$(cfg port); c=$(cfg container); image=$(cfg image); root=$(docker_root)
	[ -n "$port" ] || port=3000
	# 从第一秒就有可读状态：前端靠 stage+start 显示阶段与已用时长，不再长时间空白
	job_set queued "start=$(date +%s)"
	[ -n "$c" ] || { job_set failed "error=容器名未配置"; return 1; }
	if ! docker_ready; then
		if ! command -v docker >/dev/null 2>&1; then
			job_set failed "error=未找到 docker 命令，Docker 组件可能尚未安装完成"
			return 1
		fi
		detail=$(run_to 8 docker info 2>&1 | tr '\r\n' '  ' | cut -c1-240)
		job_set failed "error=dockerd 未就绪：${detail:-无输出}"
		return 1
	fi
	is_overlay_path "$root" && { job_set failed "error=Docker 数据目录仍在系统 4G 分区上，请先配置独立数据分区"; return 1; }
	port_busy "$port" && { job_set failed "error=端口 $port 已被占用，请在页面改端口"; return 1; }

	d=$(backup_conf "$(date +%Y%m%d-%H%M%S)-deploy")
	mkdir -p "$root/newapi" "$root/wa-secrets" "$root/wa-backups"
	chmod 700 "$root/wa-secrets"
	secret=$(cfg session_secret)
	if [ -z "$secret" ]; then
		secret=$(cat /proc/sys/kernel/random/uuid | tr -d '-')
		case "$secret" in ''|*[!0-9a-f]*) job_set failed "error=无法生成会话密钥"; return 1;; esac
		[ "${#secret}" -eq 32 ] || { job_set failed "error=无法生成会话密钥"; return 1; }
		cfg_set session_secret "$secret"; cfg_commit
	fi
	write_kv "$root/wa-secrets/session.secret" "SESSION_SECRET=$secret"
	chmod 600 "$root/wa-secrets/session.secret"
	cp "$d/container.json" "$root/wa-backups/container-$(date +%s).json" 2>/dev/null || true

	# 先写事务再动任何东西：即使中途失败，诊断页也能看到这次操作做到哪一步。
	log "DEPLOY start: container=$c image=$image port=$port root=$root"
	txn_set "stage=deploy_started" "kind=deploy" "backup_dir=$d" "backup_name=" \
		"new_container_created=0" "firewall_created=0" "ts=$(date +%s)" "port=$port" "image=$image"
	job_set pulling
	log "CMD docker pull $image"
	out="$STATE/deploy-pull.log"
	pull_ok=0; detail=""
	run_to "$TIMEOUT_PULL" docker pull "$image" >"$out" 2>&1 && pull_ok=1
	[ "$pull_ok" = 1 ] || { detail=$(short_err "$out"); log "FAIL docker pull (direct): $detail"; }

	# 直连失败时换一条入口：本机 HTTP 代理（OpenClash 等），CONNECT 由远端解析域名
	if [ "$pull_ok" = 0 ]; then
		proxy=$(local_proxy)
		if [ -n "$proxy" ]; then
			out="$STATE/deploy-pull-proxy.log"
			log "RETRY docker pull $image（代理 $proxy）"
			if ( export HTTP_PROXY="$proxy" HTTPS_PROXY="$proxy" http_proxy="$proxy" https_proxy="$proxy" \
			          NO_PROXY="127.0.0.1,localhost"
			     run_to "$TIMEOUT_PULL" docker pull "$image" ) >"$out" 2>&1; then
				pull_ok=1; detail=""; log "OK docker pull $image (代理)"
			else
				detail=$(short_err "$out"); log "FAIL docker pull (代理): $detail"
			fi
		else
			log "SKIP docker pull 代理兜底：本机未发现监听中的 HTTP 代理端口"
		fi
	fi

	if [ "$pull_ok" = 0 ]; then
		rollback "镜像拉取失败：直连与本机代理均未成功。请检查本机到镜像仓库的出站网络，或改用可访问的镜像地址。Docker 输出：${detail:-无}"
		return 1
	fi
	log "OK docker pull $image"

	# Docker -p 负责 DNAT；这里补 fw4 的 LAN→docker 放行。只新增一条本插件窄规则。
	# 不能用 detail=$(ensure_firewall_rule)：命令替换会开子 shell，FIREWALL_CREATED 回不到父进程，
	# 事务会漏记“本次新建规则”，回滚就无法删除它。输出落盘后再读取，变量留在同一 shell。
	out="$STATE/deploy-firewall.log"
	if ! ensure_firewall_rule >"$out" 2>&1; then
		detail=$(short_err "$out")
		rollback "局域网访问规则配置失败：${detail:-无输出}"
		return 1
	fi
	txn_set "stage=deploy_firewall" "kind=deploy" "backup_dir=$d" "backup_name=" \
		"new_container_created=0" "firewall_created=$FIREWALL_CREATED" \
		"firewall_section=$(cfg firewall_section)" "ts=$(date +%s)" "port=$port" "image=$image"

	# 镜像到位后才动旧容器：拉取失败不会影响到正在跑的服务。
	# 旧容器改名保留，新容器健康检查失败时能原样换回。
	if backup_container "$c"; then
		backup_name=$RENAMED_BACKUP
	else
		return 1
	fi
	txn_set "stage=deploy_ready_to_run" "kind=deploy" "backup_dir=$d" "backup_name=$backup_name" \
		"new_container_created=0" "firewall_created=$FIREWALL_CREATED" \
		"firewall_section=$(cfg firewall_section)" "ts=$(date +%s)" "port=$port" "image=$image"

	job_set starting
	log "CMD docker run --name $c -p $ip:$port:3000 -v $root/newapi:/data -e SESSION_SECRET=<redacted> $image"
	out="$STATE/deploy-run.log"
	if ! docker run -d --name "$c" --restart unless-stopped \
		-p "$ip:$port:3000" \
		-v "$root/newapi:/data" \
		-e "TZ=$(uci -q get system.@system[0].zonename 2>/dev/null || echo Asia/Shanghai)" \
		-e "SESSION_SECRET=$secret" \
		"$image" >"$out" 2>&1; then
		detail=$(short_err "$out")
		log "FAIL docker run: $detail"
		rollback "容器启动失败：${detail:-无错误输出}"
		return 1
	fi
	txn_set "stage=deploy_container" "kind=deploy" "backup_dir=$d" "backup_name=$backup_name" \
		"new_container_created=1" "firewall_created=$FIREWALL_CREATED" \
		"firewall_section=$(cfg firewall_section)" "ts=$(date +%s)" "port=$port" "image=$image"
	job_set health_check
	i=0
	while [ $i -lt 30 ]; do
		[ "$(container_state "$c")" = running ] && http_ok "http://$ip:$port/" && break
		sleep 2; i=$((i+1))
	done
	if [ "$(container_state "$c")" != running ]; then
		log "CMD docker logs --tail 30 $c"
		out="$STATE/deploy-health.log"
		docker logs --tail 30 "$c" >"$out" 2>&1 || true
		detail=$(short_err "$out")
		log "FAIL health check: $detail"
		rollback "容器健康检查失败：${detail:-容器未运行且无日志}"
		return 1
	fi
	if [ -n "$backup_name" ]; then docker rm -f "$backup_name" >/dev/null 2>&1 || true; fi
	cfg_set enabled 1; cfg_commit
	rm -f "$TXN" "$SETUP_STATUS"
	job_set ready "base_url=http://$ip:$port/v1"
	log "deploy ready: $c http://$ip:$port/v1"
	return 0
}

run_undeploy() {
	local c; c=$(cfg container)
	[ -n "$c" ] || return 0
	docker rm -f "$c" >/dev/null 2>&1 || true
	remove_firewall_rule
	cfg_set enabled 0; cfg_commit
	rm -f "$SETUP_STATUS"
	job_set ready
	log "undeploy done: $c (数据卷保留)"
}

# ---- watchdog：卡住的事务/作业自动回滚，不触碰系统运行 ----
do_watchdog() {
	local now ts stage
	now=$(date +%s)
	if [ -f "$TXN" ]; then
		ts=$(txn_get ts); [ -n "$ts" ] || ts=$now
		[ $((now - ts)) -gt "$TIMEOUT_DEPLOY" ] && { log "watchdog: txn 超时"; rollback "watchdog: 事务超时"; }
	fi
	if [ -f "$JOB" ]; then
		stage=$(sed -n 's/^stage=//p' "$JOB" | head -1)
		ts=$(sed -n 's/^ts=//p' "$JOB" | head -1); [ -n "$ts" ] || ts=$now
		case "$stage" in pulling|starting|health_check|formatting|mounting|restarting_docker)
			[ $((now - ts)) -gt "$TIMEOUT_DEPLOY" ] && { log "watchdog: job 超时 ($stage)"; rollback "watchdog: 作业超时"; }
			;;
		esac
	fi
	# 清理过期确认 token
	[ -d "$TOKENS" ] || return 0
	for f in "$TOKENS"/*; do
		[ -f "$f" ] || continue
		ts=$(sed -n 's/^ts=//p' "$f" | head -1)
		[ -n "$ts" ] && [ $((now - ts)) -gt 300 ] && rm -f "$f"
	done
	return 0
}

# ---- 自动使用系统盘尾部空闲空间建立 /mnt/data（复用首启脚本）----
do_auto_storage() {
	local script=/usr/libexec/wrtafterai/firstboot-data.sh mp reason root
	[ -x "$script" ] || { echo "error=固件缺少首启分区脚本，请使用完整版固件"; return 1; }
	"$script" >/dev/null 2>&1
	mp=$(mount_point_of /mnt/data | awk '{print $1}')
	root=$(docker_root)
	reason=$(uci -q get wrtafterai.data.reason 2>/dev/null || echo unknown)
	if [ -z "$mp" ] || is_overlay_path /mnt/data || is_overlay_path "$root"; then
		echo "error=自动分区未完成（$reason）。若系统盘没有未分配空间，请接一块≥8G空闲盘或在磁盘管理中留出空闲空间后重试"
		return 1
	fi
	echo "success=1"
	echo "mount=$mp"
	echo "docker_data_root=$root"
	return 0
}

# ---- 保存页面设置（只允许白名单字段与合法值）----
do_save_settings() { # port=... image=... listen_ip=...
	local kv k v
	for kv in "$@"; do
		k=${kv%%=*}; v=${kv#*=}
		case "$k" in
			port) case "$v" in ''|*[!0-9]*) echo "error=端口必须是数字"; return 1;; esac
				[ "$v" -ge 1 ] && [ "$v" -le 65535 ] || { echo "error=端口超出范围"; return 1; }
				cfg_set port "$v" ;;
			listen_ip) case "$v" in ''|*[!0-9.]*) echo "error=IP 格式不合法"; return 1;; esac
				cfg_set listen_ip "$v" ;;
			image) case "$v" in *[!a-zA-Z0-9._:/-]*) echo "error=镜像名含非法字符"; return 1;; esac
				cfg_set image "$v" ;;
			hostname) case "$v" in *[!a-zA-Z0-9-]*|-*|*-) echo "error=主机名含非法字符"; return 1;; esac
				[ "${#v}" -le 63 ] || { echo "error=主机名过长"; return 1; }
				cfg_set hostname "$v" ;;
			*) echo "error=不允许修改 $k"; return 1 ;;
		esac
	done
	cfg_commit
	echo "success=1"
}

# ---- 可选主机名：写入 dnsmasq 的 hosts 层（config domain），不用 DHCP 静态租约 ----
# 为什么不是 config host：dnsmasq.init 的 dhcp_host_add() 只有在该段带 option dns '1'
# 时才写 hosts 文件，否则只生成 --dhcp-host=名字,IP —— 那是 DHCP 保留地址通道，
# 不注册 DNS，页面上填了主机名也解析不出来。
# config domain 由 dhcp_domain_add() 直接写进 /tmp/hosts，立即可解析，
# 不占用 DHCP 租约，也不影响任何客户端的地址分配。
# 写裸名：配合 domain=afterai + expandhosts=1，<name> 与 <name>.afterai 同时可用。
sync_dns_host() {
	local name ip sec
	name=$(cfg hostname); ip=$(lan_ip); sec=$(cfg dns_section)

	# 清掉上一次写入的段（旧版本可能留下的是 config host）
	if [ -n "$sec" ] && uci -q get "dhcp.$sec" >/dev/null 2>&1; then
		uci -q delete "dhcp.$sec"
	fi
	uci -q delete "$CONF.main.dns_section" 2>/dev/null || true

	# aigw / router 由 dns-guard.sh 统一维护，这里不重复写
	case "$(echo "$name" | tr 'A-Z' 'a-z')" in
		''|0|aigw|router) ;;
		*)
			sec=$(uci -q add dhcp domain 2>/dev/null) || sec=""
			if [ -n "$sec" ]; then
				uci -q set "dhcp.$sec.name=$name"
				uci -q set "dhcp.$sec.ip=$ip"
				cfg_set dns_section "$sec"
			fi ;;
	esac

	uci -q commit dhcp 2>/dev/null || true
	cfg_commit
	/etc/init.d/dnsmasq reload >/dev/null 2>&1 || true
	return 0
}

# ---- 接入自检（只读）：端口监听 + 本机 HTTP 200 ----
do_access_check() {
	local ip port host
	ip=$(lan_ip); port=$(cfg port); [ -n "$port" ] || port=3000
	host=$(cfg hostname)
	echo "listen_ok=$(port_busy "$port" && echo 1 || echo 0)"
	echo "http_ok=$(http_ok "http://$ip:$port/" && echo 1 || echo 0)"
	echo "firewall_ok=$(firewall_rule_ok && echo 1 || echo 0)"
	echo "host=$host"
	echo "base_url=http://$ip:$port/v1"
	echo "admin_url=http://$ip:$port"
	if [ -n "$host" ]; then
		echo "hostname_url=http://$host:$port"
	fi
}

do_access_done() {
	cfg_set access_confirmed 1; cfg_commit
	echo "success=1"
}

# 独立修复 LAN → Docker 放行规则：幂等，不重建容器、不动数据卷与其它防火墙规则。
# 存在的意义：放行状态是可见的健康项，就必须有一个就地可执行的修复动作，
# 不能把用户引回「重新配置」却让所有步骤都显示「已完成」而无处下手。
do_fix_firewall() {
	local port out
	port=$(cfg port); [ -n "$port" ] || port=3000
	uci -q get firewall.docker >/dev/null 2>&1 || { echo "error=Docker 防火墙区域不存在，请先完成容器部署"; return 1; }
	out="$STATE/fix-firewall.log"
	if ! ensure_firewall_rule >"$out" 2>&1; then
		echo "error=放行规则写入失败：$(short_err "$out")"
		return 1
	fi
	echo "success=1"
	echo "firewall_rule=$(firewall_rule_ok && echo 1 || echo 0)"
	echo "port=$port"
}

# 受控初始化：调用 New API 自带的 /api/setup 创建管理员并设置使用模式。
# 密码只在这次请求的 JSON body 里出现，不写 UCI、不写日志、不回显给前端。
do_setup_init() {
	local token=${1:-} u=${2:-} p=${3:-} mode=${4:-0}
	local ip port url resp err rc msg bad
	case "$u" in ''|*[!A-Za-z0-9_-]*) echo "error=管理员用户名只能包含字母、数字、下划线和连字符"; return 1 ;; esac
	[ "${#u}" -le 12 ] || { echo "error=管理员用户名不能超过 12 个字符"; return 1; }
	[ -n "$p" ] || { echo "error=密码不能为空"; return 1; }
	bad=$(printf '%s' "$p" | tr -d 'A-Za-z0-9@#%^&*+=_.-')
	[ -z "$bad" ] || { echo "error=密码只能包含字母、数字和 @#%^&*+=_.- 符号"; return 1; }
	[ "${#p}" -ge 8 ] && [ "${#p}" -le 64 ] || { echo "error=密码长度须为 8-64 个字符"; return 1; }
	case "$mode" in 1|0) ;; *) echo "error=使用模式参数无效"; return 1 ;; esac
	[ "$(container_state "$(cfg container)")" = running ] || { echo "error=网关容器未运行，无法初始化"; return 1; }
	command -v curl >/dev/null 2>&1 || { echo "error=固件缺少 curl，无法调用初始化接口"; return 1; }
	# 前置读取真实状态：读不到就拒绝初始化（不再让用户对着不可知状态提交）
	probe="$STATE/setup-pre.tmp"
	if ! setup_probe "$probe"; then
		reason=$(sed -n 's/^reason=//p' "$probe" | head -1)
		rm -f "$probe" >/dev/null 2>&1 || true
		echo "error=无法确认网关初始化状态，已阻止提交：${reason:-状态不可读}。请先恢复容器与网络，再点「重新检测」"
		return 1
	fi
	cur=$(sed -n 's/^status=//p' "$probe" | head -1)
	root=$(sed -n 's/^root_init=//p' "$probe" | head -1)
	db=$(sed -n 's/^database=//p' "$probe" | head -1)
	rm -f "$probe" >/dev/null 2>&1 || true
	if [ "$cur" = 1 ]; then
		echo "success=1"; echo "setup_status=1"; echo "note=网关已初始化，无需重复提交"
		return 0
	fi
	if [ "$root" = 1 ]; then
		echo "error=检测到半初始化状态：数据库中已有管理员账号（root_init=true），但网关未标记为已初始化。此时接口会跳过创建账号，你填写的用户名与密码不会生效。请打开管理后台用已有账号处理，或在确认要重建数据后再初始化"
		return 1
	fi
	case "$db" in ''|unknown) echo "error=网关数据库未就绪（database_type 未知），已阻止初始化"; return 1 ;; esac
	ip=$(lan_ip); port=$(cfg port); [ -n "$port" ] || port=3000
	url="http://$ip:$port/api/setup"
	err="$STATE/setup-init.log"
	resp=$(printf '{"username":"%s","password":"%s","confirmPassword":"%s","SelfUseModeEnabled":%s,"DemoSiteEnabled":false}' \
		"$u" "$p" "$p" "$([ "$mode" = 1 ] && echo true || echo false)" \
		| curl -s -m 25 --noproxy '*' -H 'Content-Type: application/json' --data-binary @- "$url" 2>"$err")
	rc=$?
	if [ "$rc" -ne 0 ]; then
		echo "error=初始化请求失败：$(short_err "$err")"
		return 1
	fi
	compact=$(printf '%s' "$resp" | tr -d ' \t\r\n')
	case "$compact" in
		*'"success":true'*) ;;
		*)
			msg=$(printf '%s' "$resp" | sed -n 's/.*"message"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1 | cut -c1-160)
			[ -n "$msg" ] || msg=$(printf '%s' "$resp" | tr '\r\n' '   ' | cut -c1-160)
			echo "error=初始化失败：${msg:-接口未返回成功}"
			return 1
			;;
	esac
	# 不本地自证成功：回读 GET /api/setup，必须由网关自己报告 status=true。
	# 让下一轮状态读取立即穿透缓存，避免前端拿到 10 秒内的旧值。
	write_kv "$SETUP_STATUS" "ts=0" "status=0" "available=0" "root_init=0" "database=initialized" \
		"reason=初始化请求已提交，正在等待网关确认" >/dev/null 2>&1 || true
	probe="$STATE/setup-verify.tmp"; i=0
	while [ $i -lt 8 ]; do
		if setup_probe "$probe" && [ "$(sed -n 's/^status=//p' "$probe" | head -1)" = 1 ]; then
			st=$(sed -n 's/^status=//p' "$probe" | head -1)
			root=$(sed -n 's/^root_init=//p' "$probe" | head -1)
			db=$(sed -n 's/^database=//p' "$probe" | head -1)
			write_kv "$SETUP_STATUS" "ts=$(date +%s)" "status=$st" "available=1" "root_init=$root" "database=$db" "reason=" >/dev/null 2>&1 || true
			rm -f "$probe" >/dev/null 2>&1 || true
			echo "success=1"
			echo "setup_status=1"
			return 0
		fi
		sleep 1; i=$((i+1))
	done
	reason=$(sed -n 's/^reason=//p' "$probe" 2>/dev/null | head -1)
	rm -f "$probe" >/dev/null 2>&1 || true
	echo "error=初始化请求已提交，但回读网关状态未确认成功（${reason:-网关仍报告未初始化}）。请点「重新检测」核对真实状态，不要重复提交初始化"
	return 1
}

cmd=${1:-}
case "$cmd" in
	docker_up)
		/etc/init.d/dockerd restart >/dev/null 2>&1
		local_ok=$(docker_ready && echo 1 || echo 0)
		echo "success=$local_ok"
		[ "$local_ok" = "1" ] || echo "error=Docker 启动失败，请查看系统日志"
		;;
	status) do_status ;;
	setup_status) do_setup_status ;;
	diagnostics) do_diagnostics ;;
	container_logs) shift; do_container_logs "${1:-120}" ;;
	container_action)
		check_token container_action "$2" || exit 1
		run_container_action "$3" ;;
	access_check) do_access_check ;;
	access_done) do_access_done ;;
	fix_firewall)
		check_token fix_firewall "$2" || exit 1
		do_fix_firewall ;;
	setup_init)
		check_token setup_init "$2" || exit 1
		do_setup_init "$2" "$3" "$4" "${5:-0}" ;;
	candidates) do_candidates ;;
	free_tail) do_free_tail ;;
	preview) shift; do_preview "$@" ;;
	save_settings) shift; do_save_settings "$@" && sync_dns_host ;;
	check) # 内部：确认 token 校验（由 ucode 调用前置），仅返回状态
		shift; check_token "$@" && echo "success=1" ;;
	storage) # storage <token> <dev> <fstype> <mount>
		check_token storage "$2" || exit 1
		if [ -f "$TXN" ]; then echo "error=已有事务进行中"; exit 1; fi
		job_set queued
		setsid /bin/sh -c "/usr/libexec/wrtafterai-aigw/aigw-helper.sh run_storage '$3' '$4' '$5'" >/dev/null 2>&1 < /dev/null &
		echo "started=1" ;;
	auto_storage)
		check_token auto_storage "$2" || exit 1
		do_auto_storage ;;
	deploy)
		check_token deploy "$2" || exit 1
		if [ -f "$TXN" ]; then echo "error=已有事务进行中"; exit 1; fi
		job_set queued
		setsid /bin/sh -c "/usr/libexec/wrtafterai-aigw/aigw-helper.sh run_deploy" >/dev/null 2>&1 < /dev/null &
		echo "started=1" ;;
	undeploy)
		check_token undeploy "$2" || exit 1
		run_undeploy; echo "started=1" ;;
	rollback)
		check_token rollback "$2" || exit 1
		rollback "用户手动回滚"; echo "started=1" ;;
	run_storage) shift; run_storage "$@" ;;
	run_deploy) run_deploy ;;
	watchdog) do_watchdog ;;
	*) echo "error=unknown command"; exit 1 ;;
esac
