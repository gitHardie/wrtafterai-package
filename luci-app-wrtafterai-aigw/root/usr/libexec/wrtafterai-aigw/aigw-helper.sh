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
BACKUPS=/etc/wrtafterai/backup/aigw
TIMEOUT_DEPLOY=900
TIMEOUT_PULL=600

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
docker_ready() { command -v docker >/dev/null 2>&1 && timeout 8 docker info >/dev/null 2>&1; }
port_busy() { netstat -tln 2>/dev/null | awk -v p=":$1" '$4 ~ p"$" {f=1} END{exit !f}'; }
container_state() {
	docker inspect -f '{{.State.Status}}' "$1" 2>/dev/null || echo absent
}

write_kv() { # $1=file, 其余 key=value
	local f=$1; shift
	( for kv in "$@"; do echo "$kv"; done ) > "$f"
	chmod 600 "$f"
}
job_set() {
	local stage=$1; shift
	write_kv "$JOB" "stage=$stage" "ts=$(date +%s)" "$@"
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
	[ -n "$d" ] && restore_conf "$d"
	[ "$(txn_get kind)" = "storage" ] && /etc/init.d/dockerd restart >/dev/null 2>&1 || true
	rm -f "$TXN"
	job_set failed "error=$reason"
	log "ROLLBACK done"
}

# ---- 状态（只读） ----
do_status() {
	local ip port root mount c st secret=0 mp
	ip=$(lan_ip); port=$(cfg port); [ -n "$port" ] || port=3000
	root=$(docker_root); mount=$(cfg data_mount); c=$(cfg container)
	st=$(container_state "$c")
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
	echo "base_url=http://$ip:$port/v1"
	echo "admin_url=http://$ip:$port"
	echo "secret_set=$secret"
	echo "enabled=$(cfg enabled)"
	echo "hostname=$(cfg hostname)"
	echo "access_confirmed=$(cfg access_confirmed)"
	# 深度探测（端口监听 / HTTP 200）按需在 access_check 中执行，status 不做网络探测以免拖慢页面
	echo "txn_stage=$(txn_get stage)"
	if [ -f "$JOB" ]; then
		echo "job_stage=$(sed -n 's/^stage=//p' "$JOB" | head -1)"
		echo "job_error=$(sed -n 's/^error=//p' "$JOB" | head -1)"
		echo "job_ts=$(sed -n 's/^ts=//p' "$JOB" | head -1)"
	else
		echo "job_stage=none"; echo "job_error="; echo "job_ts=0"
	fi
}

# ---- 候选数据分区（只读） ----
do_candidates() {
	local dev size mounted fstype name data_mnt
	data_mnt=$(cfg data_mount)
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
		echo "dev=$dev|size=$size|fstype=$fstype|mounted=0"
	done
}

# ---- 系统盘尾部未分配空间（只读；供"应用推荐方案"展示依据） ----
# 与 firstboot-data.sh 的 find_sysdisk / free_tail 保持同一判定口径
sys_disk() {
	local src d
	src=$(awk '$2 == "/overlay" { print $1; exit }' /proc/mounts)
	[ -z "$src" ] && src=$(awk '$2 == "/" && $1 !~ /^(overlay|rootfs)$/ { print $1; exit }' /proc/mounts)
	[ -z "$src" ] && return 1
	d=$(lsblk -no PKNAME "$src" 2>/dev/null | head -1)
	[ -z "$d" ] && return 1
	echo "/dev/$d"
}

do_free_tail() {
	local disk tail sectors size_mb
	disk=$(sys_disk 2>/dev/null) || disk=""
	echo "disk=$disk"
	if [ -z "$disk" ] || [ ! -b "$disk" ]; then
		echo "free_gb=0"; echo "free_ok=0"; return 0
	fi
	tail=$(parted -s "$disk" unit s print free 2>/dev/null |
		awk '/Free Space/ { s=$1; z=$3 } END { if (z != "") gsub(/s$/, "", s) gsub(/s$/, "", z) print s, z }')
	sectors=$(echo "$tail" | awk '{print $2}')
	if [ -z "$sectors" ]; then
		echo "free_gb=0"; echo "free_ok=0"; return 0
	fi
	size_mb=$(( sectors * 512 / 1048576 ))
	echo "free_gb=$(( size_mb / 1024 ))"
	[ "$size_mb" -ge 1024 ] && echo "free_ok=1" || echo "free_ok=0"
}

# ---- 干跑预览 + 二次确认 token ----
do_preview() {
	local kind=$1 dev=${2:-} fstype=${3:-} mount=${4:-} token
	case "$kind" in storage|auto_storage|deploy|undeploy|rollback) ;; *) echo "error=unknown preview kind"; return 1;; esac
	case "$kind" in
		storage)
			case "$dev" in /dev/[a-zA-Z0-9]*) ;; *) echo "error=非法设备"; return 1;; esac
			case "$fstype" in f2fs|ext4) ;; *) echo "error=文件系统只能是 f2fs/ext4"; return 1;; esac
			case "$mount" in /mnt/[a-zA-Z0-9_-]*) ;; *) echo "error=挂载点须在 /mnt 下"; return 1;; esac
			do_candidates | grep -q "^dev=$dev|" || { echo "error=设备不在可用候选列表中（可能已挂载或小于 8G）"; return 1; }
			;;
	esac
	token=$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')
	mkdir -p "$TOKENS"; chmod 700 "$TOKENS"
	write_kv "$TOKENS/$token" "kind=$kind" "ts=$(date +%s)"
	echo "confirm_token=$token"
	echo "kind=$kind"
	case "$kind" in
		auto_storage)
			echo "line1=检测系统盘尾部的未分配空间（不足 1G 时停止，不改动已有分区）"
			echo "line2=新建 WRTAFTERAI-DATA 分区，格式化为 f2fs（失败回退 ext4）"
			echo "line3=挂载到 /mnt/data，写入 fstab，并把 Docker 数据目录指向 /mnt/data/docker"
			echo "line4=已有 /mnt/data 或带标签数据分区时直接复用，不会重复建分区"
			echo "line5=不修改网络、防火墙、4G 系统分区与 /boot" ;;
		storage)
			echo "line1=将清空设备 $dev 上的全部数据，并格式化为 $fstype"
			echo "line2=挂载到 $mount，写入 /etc/config/fstab"
			echo "line3=把 Docker 数据目录改为 $mount/docker（当前 $(docker_root)）"
			echo "line4=重启 dockerd；失败自动恢复 fstab 与 dockerd 配置"
			echo "line5=不会修改网络、防火墙、系统分区与其他 UCI 配置"
			;;
		deploy)
			echo "line1=拉取镜像 $(cfg image)"
			echo "line2=启动容器 $(cfg container)，端口 $(lan_ip):$(cfg port) 仅监听 LAN"
			echo "line3=数据卷写入 $(docker_root)/newapi（独立分区）"
			echo "line4=生成会话密钥并保存到 0600 文件"
			echo "line5=健康检查失败则删除新容器并恢复原容器" ;;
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
	# fstab 挂载项：只增不删，避免影响用户已有挂载
	local sec
	sec=$(uci -q add fstab mount)
	uci -q batch <<-EOF
		set fstab.$sec.target='$mount'
		set fstab.$sec.device='$dev'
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

	root="$mount/docker"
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
	local ip port c image root secret d backup_name="" i
	ip=$(lan_ip); port=$(cfg port); c=$(cfg container); image=$(cfg image); root=$(docker_root)
	[ -n "$port" ] || port=3000
	[ -n "$c" ] || { job_set failed "error=容器名未配置"; return 1; }
	docker_ready || { job_set failed "error=dockerd 未就绪"; return 1; }
	is_overlay_path "$root" && { job_set failed "error=Docker 数据目录仍在系统 4G 分区上，请先配置独立数据分区"; return 1; }
	port_busy "$port" && { job_set failed "error=端口 $port 已被占用，请在页面改端口"; return 1; }

	d=$(backup_conf "$(date +%Y%m%d-%H%M%S)-deploy")
	mkdir -p "$root/newapi" "$root/wa-secrets" "$root/wa-backups"
	chmod 700 "$root/wa-secrets"
	secret=$(cfg session_secret)
	if [ -z "$secret" ]; then
		secret=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
		cfg_set session_secret "$secret"; cfg_commit
	fi
	write_kv "$root/wa-secrets/session.secret" "SESSION_SECRET=$secret"
	chmod 600 "$root/wa-secrets/session.secret"
	cp "$d/container.json" "$root/wa-backups/container-$(date +%s).json" 2>/dev/null || true

	# 旧容器改名保留，失败时可原样恢复
	if [ "$(container_state "$c")" != absent ]; then
		backup_name="${c}-wa-backup-$(date +%s)"
		docker rename "$c" "$backup_name" >/dev/null 2>&1 || { job_set failed "error=旧容器改名失败"; return 1; }
	fi
	txn_set "stage=deploy_started" "kind=deploy" "backup_dir=$d" "backup_name=$backup_name" \
		"new_container_created=0" "ts=$(date +%s)" "port=$port" "image=$image"
	job_set pulling
	timeout "$TIMEOUT_PULL" docker pull "$image" >/dev/null 2>&1 || { rollback "镜像拉取失败或超时"; return 1; }

	job_set starting
	docker run -d --name "$c" --restart unless-stopped \
		-p "$ip:$port:3000" \
		-v "$root/newapi:/data" \
		-e "TZ=$(uci -q get system.@system[0].zonename 2>/dev/null || echo Asia/Shanghai)" \
		-e "SESSION_SECRET=$secret" \
		"$image" >/dev/null 2>&1 || { rollback "容器启动失败"; return 1; }
	txn_set "stage=deploy_container" "kind=deploy" "backup_dir=$d" "backup_name=$backup_name" \
		"new_container_created=1" "ts=$(date +%s)" "port=$port" "image=$image"
	job_set health_check
	i=0
	while [ $i -lt 30 ]; do
		[ "$(container_state "$c")" = running ] && wget -q -T 2 -O - "http://$ip:$port/" >/dev/null 2>&1 && break
		sleep 2; i=$((i+1))
	done
	[ "$(container_state "$c")" = running ] || { rollback "容器健康检查失败"; return 1; }
	if [ -n "$backup_name" ]; then docker rm -f "$backup_name" >/dev/null 2>&1 || true; fi
	cfg_set enabled 1; cfg_commit
	rm -f "$TXN"
	job_set ready "base_url=http://$ip:$port/v1"
	log "deploy ready: $c http://$ip:$port/v1"
	return 0
}

run_undeploy() {
	local c; c=$(cfg container)
	[ -n "$c" ] || return 0
	docker rm -f "$c" >/dev/null 2>&1 || true
	cfg_set enabled 0; cfg_commit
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

# ---- 可选主机名：用系统自带 dnsmasq 写一条 host 解析（带备份，失败不阻断）----
sync_dns_host() {
	local name ip sec
	name=$(cfg hostname); ip=$(lan_ip)
	sec=$(cfg dns_section)
	if [ -n "$sec" ] && uci -q get "dhcp.$sec" >/dev/null 2>&1; then
		uci -q delete "dhcp.$sec"
	fi
	if [ -n "$name" ] && [ "$name" != "0" ]; then
		sec=$(uci -q add dhcp host 2>/dev/null) || sec=""
		if [ -n "$sec" ]; then
			uci -q set "dhcp.$sec.name=$name"
			uci -q set "dhcp.$sec.ip=$ip"
			cfg_set dns_section "$sec"
		fi
	fi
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
	echo "http_ok=$(wget -q -T 2 -O - "http://$ip:$port/" >/dev/null 2>&1 && echo 1 || echo 0)"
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

cmd=${1:-}
case "$cmd" in
	docker_up)
		/etc/init.d/dockerd restart >/dev/null 2>&1
		local_ok=$(docker_ready && echo 1 || echo 0)
		echo "success=$local_ok"
		[ "$local_ok" = "1" ] || echo "error=Docker 启动失败，请查看系统日志"
		;;
	status) do_status ;;
	access_check) do_access_check ;;
	access_done) do_access_done ;;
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
