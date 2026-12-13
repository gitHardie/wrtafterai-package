#!/usr/bin/env ucode

// WrtAfterAI AI 网关 - LuCI 受限后端（ubus object: wrtafterai_aigw）
// 不做 apk add：Docker 是固件编译依赖，缺失时只提示，不运行时安装。
// 所有破坏性/写操作必须带 preview 产生的 confirm_token；实际执行交给 helper 事务。

'use strict';

import { popen } from 'fs';

const HELPER = '/usr/libexec/wrtafterai-aigw/aigw-helper.sh';

function fail(msg) { return { success: false, error: msg }; }

function shell_quote(s) {
	if (s == null || s == '')
		return "''";
	return "'" + replace(s, "'", "'\\''") + "'";
}

function run(command) {
	let p = popen(command, 'r');
	if (!p)
		return { code: -1, out: '' };
	let out = '';
	for (let line = p.read('line'); length(line); line = p.read('line'))
		out += line;
	return { code: p.close(), out: trim(out) };
}

function helper(args) {
	let cmd = HELPER;
	for (let a in args)
		cmd += ' ' + shell_quote(a);
	let r = run(cmd);
	let obj = {};
	for (let line in split(r.out, '\n')) {
		if (line == '')
			continue;
		let kv = split(line, '=');
		let k = shift(kv);
		obj[k] = join('=', kv);
	}
	let lines = [];
	for (let line in split(r.out, '\n'))
		if (line != '')
			push(lines, line);
	return { code: r.code, obj: obj, lines: lines, raw: r.out };
}

function valid_dev(s) { return type(s) == 'string' && match(s, /^\/dev\/[A-Za-z0-9]{2,32}$/) != null; }
function valid_mount(s) { return type(s) == 'string' && match(s, /^\/mnt\/[A-Za-z0-9_-]{1,32}$/) != null; }
function valid_token(s) { return type(s) == 'string' && match(s, /^[0-9a-f]{24}$/) != null; }
function valid_port(s) { return type(s) == 'string' && match(s, /^[0-9]{1,5}$/) != null && int(s) >= 1 && int(s) <= 65535; }
function valid_image(s) { return type(s) == 'string' && length(s) <= 128 && match(s, /^[A-Za-z0-9._:\/-]+$/) != null; }
function valid_ip(s) { return s == null || s == '' || (type(s) == 'string' && match(s, /^[0-9.]{7,15}$/) != null); }
function valid_hostname(s) { return s == null || s == '' || (type(s) == 'string' && length(s) <= 63 && match(s, /^[A-Za-z0-9][A-Za-z0-9-]*$/) != null); }

function kv_lines_to_obj(lines) {
	let obj = {};
	for (let line in lines) {
		let kv = split(line, '=');
		let k = shift(kv);
		obj[k] = join('=', kv);
	}
	return obj;
}

const methods = {};

// Docker 由固件内置；这里只负责拉起守护进程，绝不执行 apk add。
methods.docker_up = {
	call: function() {
		let r = helper(['docker_up']);
		return r.obj.error ? fail(r.obj.error) : { success: true };
	}
};

// 只读状态：Docker、数据分区、容器、端口、Base URL、事务/作业阶段
methods.status = {
	call: function() {
		let r = helper(['status']);
		if (r.code != 0)
			return fail('状态读取失败：' + r.raw);
		let s = kv_lines_to_obj(r.lines);
		s.success = true;
		s.docker_installed = s.docker_installed == '1';
		s.docker_running = s.docker_running == '1';
		s.data_on_overlay = s.data_on_overlay == '1';
		s.data_dir_exists = s.data_dir_exists == '1';
		s.secret_set = s.secret_set == '1';
		s.listen_ok = s.listen_ok == '1';
		s.http_ok = s.http_ok == '1';
		s.firewall_rule = s.firewall_rule == '1';
		// 失败原因来自 helper 的 job 文件；字段名兼容 job_error，避免页面显示“未知错误”。
		if (s.job_error != null && s.job_error != '')
			s.error = s.job_error;
		// 状态机的单一 verdict：页面按它决定显示哪张卡片
		if (!s.docker_installed)
			s.stage = 'no_docker';
		else if (!s.docker_running)
			s.stage = 'docker_down';
		else if (s.data_on_overlay || !s.data_dir_exists)
			s.stage = 'need_storage';
		else if (s.container_state != 'running')
			s.stage = 'need_deploy';
		else if (s.access_confirmed != '1')
			s.stage = 'access_setup';
		else
			s.stage = 'ready';
		if (s.job_stage == 'pulling' || s.job_stage == 'starting' ||
			s.job_stage == 'health_check' || s.job_stage == 'formatting' ||
			s.job_stage == 'mounting' || s.job_stage == 'restarting_docker' ||
			s.job_stage == 'queued' || s.job_stage == 'rollback')
			s.stage = 'busy';
		if (s.job_stage == 'failed')
			s.stage = 'failed';
		return s;
	}
};

// 只读：把 helper 事务日志与可复现命令交给前端，不暴露会话密钥。
methods.diagnostics = {
	call: function() {
		let r = helper(['diagnostics']);
		if (r.code != 0)
			return fail('诊断信息读取失败：' + r.raw);
		let d = kv_lines_to_obj(r.lines);
		d.success = true;
		return d;
	}
};

// 只读：当前网关容器的 Docker 日志，不是 LuCI/系统日志。
methods.container_logs = {
	args: { tail: 'tail' },
	call: function(req) {
		let a = req.args || {};
		let tail = a.tail == null ? '120' : a.tail;
		if (type(tail) != 'string' || match(tail, /^[0-9]{1,3}$/) == null)
			return fail('日志条数必须是 1-300 的整数');
		let r = helper(['container_logs', tail]);
		if (r.code != 0 || r.obj.error)
			return fail(r.obj.error || ('容器日志读取失败：' + r.raw));
		let keys = [];
		let logs = [];
		for (let k in r.obj)
			if (match(k, /^log_[0-9]+$/))
				push(keys, k);
		// ucode 没有 Array.sort()，这里做插入排序；helper 的 log_NNN 已零填充。
		for (let i = 1; i < length(keys); i++) {
			let cur = keys[i];
			let j = i - 1;
			while (j >= 0 && keys[j] > cur) {
				keys[j + 1] = keys[j];
				j--;
			}
			keys[j + 1] = cur;
		}
		// ucode 的 for...in 遍历数组值，不再用 keys[k] 二次索引。
		for (let k in keys)
			push(logs, r.obj[k]);
		return { success: true, logs: logs };
	}
};

// 受控写：容器 start/stop/restart，必须带 preview 产生的一次性确认令牌。
methods.container_action = {
	args: { token: 'token', action: 'action' },
	call: function(req) {
		let a = req.args || {};
		if (!valid_token(a.token)) return fail('缺少有效的二次确认');
		if (a.action != 'start' && a.action != 'stop' && a.action != 'restart')
			return fail('不支持的容器操作');
		let r = helper(['container_action', a.token, a.action]);
		return r.obj.error ? fail(r.obj.error) : { success: true, action: a.action };
	}
};

// 只读：可用空闲分区（≥8G、未挂载、非 loop/ram）
methods.storage_candidates = {
	call: function() {
		let r = helper(['candidates']);
		let list = [];
		for (let line in r.lines) {
			let item = {};
			for (let part in split(line, '|')) {
				let kv = split(part, '=');
				let k = shift(kv);
				item[k] = join('=', kv);
			}
			push(list, item);
		}
		// 附带系统盘尾部未分配空间：它不是一个"分区"，无法出现在 candidates 里，
		// 但正是"自动创建 /mnt/data"要用的空间，界面上必须能看到。
		let ft = helper(['free_tail']);
		let free = kv_lines_to_obj(ft.lines);
		return { success: true, candidates: list, free_tail: free };
	}
};

// 干跑预览：返回 confirm_token 与人可读的变更清单（5 分钟内有效）
methods.preview = {
	args: { kind: 'kind', dev: 'dev', fstype: 'fstype', mount: 'mount', action: 'action' },
	call: function(req) {
		let a = req.args || {};
		let kind = a.kind || '';
		if (kind != 'storage' && kind != 'auto_storage' && kind != 'deploy' &&
		    kind != 'undeploy' && kind != 'rollback' && kind != 'container_action' &&
		    kind != 'fix_firewall' && kind != 'setup_init')
			return fail('未知的操作类型');
		let args = ['preview', kind];
		if (kind == 'storage') {
			if (!valid_dev(a.dev) || !valid_mount(a.mount))
				return fail('设备或挂载点格式不合法');
			if (a.fstype != 'f2fs' && a.fstype != 'ext4')
				return fail('文件系统只能是 f2fs/ext4');
			push(args, a.dev, a.fstype, a.mount);
		} else if (kind == 'container_action') {
			if (a.action != 'start' && a.action != 'stop' && a.action != 'restart')
				return fail('不支持的容器操作');
			push(args, '', '', '', a.action);
		}
		let r = helper(args);
		if (r.code != 0 || r.obj.error)
			return fail(r.obj.error || ('预览失败：' + r.raw));
		if (!valid_token(r.obj.confirm_token))
			return fail('预览未生成有效的确认令牌，请重试');
		let lines = [];
		for (let k in r.obj)
			if (match(k, /^line[0-9]+$/))
				push(lines, r.obj[k]);
		return { success: true, confirm_token: r.obj.confirm_token, kind: kind, lines: lines };
	}
};

methods.configure_storage = {
	args: { token: 'token', dev: 'dev', fstype: 'fstype', mount: 'mount' },
	call: function(req) {
		let a = req.args || {};
		if (!valid_token(a.token) || !valid_dev(a.dev) || !valid_mount(a.mount))
			return fail('参数不合法或缺少二次确认');
		if (a.fstype != 'f2fs' && a.fstype != 'ext4')
			return fail('文件系统只能是 f2fs/ext4');
		let r = helper(['storage', a.token, a.dev, a.fstype, a.mount]);
		return r.obj.error ? fail(r.obj.error) : { success: true, started: true };
	}
};

// 首启分区脚本的受控入口：只处理系统盘尾部未分配空间，幂等复用已有数据分区
methods.auto_storage = {
	args: { token: 'token' },
	call: function(req) {
		let a = req.args || {};
		if (!valid_token(a.token))
			return fail('缺少有效的二次确认');
		let r = helper(['auto_storage', a.token]);
		return r.obj.error ? fail(r.obj.error) : { success: true, started: true };
	}
};

methods.save_settings = {
	args: { port: 'port', image: 'image', listen_ip: 'listen_ip', hostname: 'hostname' },
	call: function(req) {
		let a = req.args || {};
		if (!valid_hostname(a.hostname))
			return fail('主机名只能是字母、数字与连字符，且不超过 63 字符');
		if (a.port != null && !valid_port(a.port))
			return fail('端口必须是 1-65535 的数字');
		if (a.image != null && !valid_image(a.image))
			return fail('镜像名含非法字符');
		if (!valid_ip(a.listen_ip))
			return fail('IP 格式不合法');
		let args = ['save_settings'];
		if (a.port != null) push(args, 'port=' + a.port);
		if (a.image != null) push(args, 'image=' + a.image);
		if (a.listen_ip != null) push(args, 'listen_ip=' + a.listen_ip);
		if (a.hostname != null) push(args, 'hostname=' + a.hostname);
		let r = helper(args);
		return r.obj.error ? fail(r.obj.error) : { success: true };
	}
};

// 受控写：独立修复 LAN→Docker 放行规则（幂等，不重建容器、不动数据）。
// 让「状态里可见的异常」在原地就有可执行的修复动作，而不是把用户引回向导。
methods.fix_firewall = {
	args: { token: 'token' },
	call: function(req) {
		let a = req.args || {};
		if (!valid_token(a.token))
			return fail('缺少有效的二次确认');
		let r = helper(['fix_firewall', a.token]);
		return r.obj.error ? fail(r.obj.error) :
			{ success: true, firewall_rule: r.obj.firewall_rule == '1', port: r.obj.port || '' };
	}
};

// 只读：New API 自身初始化状态（status/available/root_init/database）
methods.setup_status = {
	call: function() {
		let r = helper(['setup_status']);
		if (r.obj.error)
			return fail(r.obj.error);
		return {
			success: true,
			setup_status: r.obj.status == '1',
			setup_available: r.obj.available == '1',
			root_init: r.obj.root_init == '1',
			database: r.obj.database || 'unknown',
			setup_reason: r.obj.reason || ''
		};
	}
};

// 受控写：一次性初始化 New API（创建管理员 + 使用模式），密码不落盘、不回显。
methods.setup_init = {
	args: { token: 'token', username: 'username', password: 'password', mode: 'mode' },
	call: function(req) {
		let a = req.args || {};
		if (!valid_token(a.token))
			return fail('缺少有效的二次确认');
		if (type(a.username) != 'string' || length(a.username) < 1 || length(a.username) > 12 ||
		    match(a.username, /^[A-Za-z0-9_-]+$/) == null)
			return fail('管理员用户名只能包含字母、数字、下划线和连字符（1-12 位）');
		if (type(a.password) != 'string' || length(a.password) < 8 || length(a.password) > 64 ||
		    match(a.password, /^[A-Za-z0-9@#%^&*+=_.-]+$/) == null)
			return fail('密码须为 8-64 位字母、数字或 @#%^&*+=_.- 符号');
		let mode = (a.mode == 1 || a.mode == true) ? '1' : '0';
		let r = helper(['setup_init', a.token, a.username, a.password, mode]);
		return r.obj.error ? fail(r.obj.error) :
			{ success: true, setup_status: r.obj.setup_status == '1' };
	}
};

// 只读：接入自检（端口监听 + 本机 HTTP + LAN→Docker 放行规则）
methods.access_check = {
	call: function() {
		let r = helper(['access_check']);
		if (r.code != 0)
			return fail('接入自检失败：' + r.raw);
		let o = kv_lines_to_obj(r.lines);
		return {
			success: true,
			listen_ok: o.listen_ok == '1',
			http_ok: o.http_ok == '1',
			firewall_ok: o.firewall_ok == '1',
			host: o.host || '',
			base_url: o.base_url || '',
			admin_url: o.admin_url || ''
		};
	}
};

// 交付确认：仅写自有 UCI 标记，不触碰网络/防火墙
methods.access_done = {
	call: function() {
		let r = helper(['access_done']);
		return r.obj.error ? fail(r.obj.error) : { success: true };
	}
};

methods.deploy = {
	args: { token: 'token' },
	call: function(req) {
		let a = req.args || {};
		if (!valid_token(a.token)) return fail('缺少有效的二次确认');
		let r = helper(['deploy', a.token]);
		return r.obj.error ? fail(r.obj.error) : { success: true, started: true };
	}
};

methods.undeploy = {
	args: { token: 'token' },
	call: function(req) {
		let a = req.args || {};
		if (!valid_token(a.token)) return fail('缺少有效的二次确认');
		let r = helper(['undeploy', a.token]);
		return r.obj.error ? fail(r.obj.error) : { success: true, started: true };
	}
};

methods.rollback = {
	args: { token: 'token' },
	call: function(req) {
		let a = req.args || {};
		if (!valid_token(a.token)) return fail('缺少有效的二次确认');
		let r = helper(['rollback', a.token]);
		return r.obj.error ? fail(r.obj.error) : { success: true, started: true };
	}
};

return { 'wrtafterai_aigw': methods };
