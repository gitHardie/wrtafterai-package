#!/usr/bin/env ucode

// WrtAfterAI 网络调度 - LuCI 受限后端（ubus object: wrtafterai_netsched）
// 只做参数白名单校验 + ACL 门闩 + 固定子命令转发；业务逻辑全在 wrtafterai-mcp 的 Go 子包。
// 子命令输出单行 JSON；敏感值由后端 <redacted>，错误经 error 字段完整透传。

'use strict';

import { popen } from 'fs';

const BACKEND = '/usr/bin/wrtafterai-mcp';
const TOKEN_RE = /^[0-9a-f]{24}$/;
const OPT_RE = /^[a-z_]{1,32}$/;

// 派生字段不允许用户直接写；由 detect / wizard_apply 内部维护。
const RESERVED = [ 'detected_mode', 'wizard_done', 'wizard_at', 'write', 'ai_write' ];

function fail(msg) { return { success: false, error: msg }; }

function shell_quote(s) {
	if (s == null || s == '')
		return "''";
	return "'" + replace(s, "'", "'\\''") + "'";
}

// 2>&1 捕获后端 stderr（Go panic / init 失败等），不允许静默丢弃后只报「未知错误」。
function run(command) {
	let p = popen(command + ' 2>&1', 'r');
	if (!p)
		return { code: -1, out: '' };
	let out = '';
	for (let line = p.read('line'); length(line); line = p.read('line'))
		out += line;
	return { code: p.close(), out: trim(out) };
}

function excerpt(s) {
	if (s == '') return '无输出';
	return length(s) > 300 ? substr(s, 0, 300) + '…' : s;
}

// 固定命令 + 单个 JSON 参数；不拼任意路径、不开放任意命令。
// 注意 ucode 的 json() 只做解析，序列化必须用 sprintf('%J', obj)；
// 用 json(obj) 会抛异常，rpcd 转 UBUS_STATUS_UNKNOWN_ERROR(9)，前端只看到「未知错误」。
function backend(cmd, args) {
	let c = BACKEND + ' netsched ' + shell_quote(cmd);
	if (args != null)
		c += ' ' + shell_quote(sprintf('%J', args));
	let r = run(c);
	if (r.code != 0)
		return fail('netsched ' + cmd + ' 执行失败（exit ' + r.code + '）：' + excerpt(r.out));
	if (r.out == '')
		return fail('netsched ' + cmd + ' 无返回数据');
	let obj;
	try { obj = json(r.out); }
	catch (e) { return fail('netsched ' + cmd + ' 返回不是合法 JSON：' + excerpt(r.out)); }
	if (type(obj) != 'object')
		return fail('netsched ' + cmd + ' 返回格式错误：' + excerpt(r.out));
	return obj;
}

function valid_token(s) { return type(s) == 'string' && match(s, TOKEN_RE) != null; }
function valid_range(s) { return s == null || s == '' || (type(s) == 'string' && match(s, /^[a-z0-9]{1,12}$/) != null); }
function valid_key(s) { return s == null || s == '' || (type(s) == 'string' && length(s) <= 128 && match(s, /^[A-Za-z0-9._:\/\- ]{1,128}$/) != null); }
function valid_int(v, lo, hi) {
	if (v == null || v == '') return true;
	let n = int(v);
	return n >= lo && n <= hi;
}
function valid_ip(s) {
	if (type(s) != 'string' || length(s) > 15) return false;
	// 只接受点分四段十进制 IPv4，段值 1-254 段首（后端再做 net.ParseIP 精校）。
	let parts = split(s, '.');
	if (length(parts) != 4) return false;
	for (let p in parts) {
		if (match(p, /^\d{1,3}$/) == null) return false;
		let n = int(p);
		if (n < 0 || n > 255) return false;
	}
	return true;
}
function valid_mode(s) { return s == 'temp' || s == 'long'; }
function valid_rate(v) { return type(v) == 'int' && v >= 1 && v <= 1000; }

function valid_patch(p) {
	if (type(p) != 'object') return false;
	for (let k in p) {
		if (match(k, OPT_RE) == null) return false;
		if (index(RESERVED, k) >= 0) return false;
		if (type(p[k]) != 'string' && type(p[k]) != 'int' && type(p[k]) != 'bool') return false;
		if (type(p[k]) == 'string' && length(p[k]) > 1024) return false;
	}
	return true;
}

const methods = {};

// ---- 只读 ----
methods.detect = {
	args: { fresh: 32 },
	call: function(req) {
		let a = req.args || {};
		if (!valid_int(a.fresh, 0, 1)) return fail('fresh 参数非法');
		return backend('detect', { fresh: int(a.fresh || 0) });
	}
};

methods.status = {
	call: function() { return backend('status'); }
};

methods.flow_view = {
	args: { range: 'range' },
	call: function(req) {
		let a = req.args || {};
		if (!valid_range(a.range)) return fail('range 参数非法');
		return backend('flow_view', { range: a.range || '' });
	}
};

// rpcd ucode 的 args 值是 blobmsg 类型提示：字符串 → STRING，整数 → INT*，对象 → TABLE。
// page/size 由前端以数字传入，必须声明为整数，否则 ubus 会回 Invalid argument。
methods.query = {
	args: { filters: {}, page: 32, size: 32 },
	call: function(req) {
		let a = req.args || {};
		let f = a.filters || {};
		if (type(f) != 'object') return fail('filters 参数非法');
		if (!valid_int(a.page, 1, 100000)) return fail('page 参数非法');
		if (!valid_int(a.size, 1, 200)) return fail('size 参数非法（上限 200）');
		let args = { filters: f, page: int(a.page || 1), size: int(a.size || 50) };
		return backend('query', args);
	}
};

methods.ai_context = {
	args: { event_id: 'event_id', target: 'target' },
	call: function(req) {
		let a = req.args || {};
		if (!valid_key(a.event_id) || !valid_key(a.target)) return fail('event_id / target 参数非法');
		// 两者都为空是合法调用：总览页「让 AI 诊断当前流量」取全局最近事件上下文。
		return backend('ai_context', { event_id: a.event_id || '', target: a.target || '' });
	}
};

methods.config_get = {
	call: function() { return backend('config_get'); }
};

// ---- 写（仅配置）：两阶段二次确认 ----
// 不带 token → 后端返回预览 + confirm_token，不写任何东西；
// 带 token  → 后端校验 token 后才写 UCI，失败回滚。
methods.config_set = {
	args: { token: 'token', patch: {} },
	call: function(req) {
		let a = req.args || {};
		if (a.token != null && a.token != '' && !valid_token(a.token)) return fail('确认令牌格式非法');
		if (!valid_patch(a.patch || {})) return fail('patch 含非法字段或值');
		return backend('config_set', { token: a.token || '', patch: a.patch || {} });
	}
};

methods.wizard_apply = {
	args: { token: 'token', payload: {} },
	call: function(req) {
		let a = req.args || {};
		if (a.token != null && a.token != '' && !valid_token(a.token)) return fail('确认令牌格式非法');
		if (type(a.payload || {}) != 'object') return fail('payload 参数非法');
		return backend('wizard_apply', { token: a.token || '', payload: a.payload || {} });
	}
};

// ---- 流量调度：按 IP 临时/长期限流（V0.2.1）----
// 执行逻辑在 wrtafterai-mcp netsched 子命令；token 为文件型一次性令牌（跨进程有效）。
methods.ip_limit_status = {
	call: function() { return backend('ip_limit_status'); }
};

methods.ip_limit_preview = {
	args: { ip: 'ip', up_mbps: 32, down_mbps: 32, mode: 'mode', ttl: 32 },
	call: function(req) {
		let a = req.args || {};
		if (!valid_ip(a.ip)) return fail('目标 IP 非法');
		if (!valid_rate(a.up_mbps) || !valid_rate(a.down_mbps)) return fail('限速值必须是 1-1000 的整数');
		if (!valid_mode(a.mode)) return fail('策略类型非法');
		if (a.ttl != null && !valid_int(a.ttl, 0, 86400)) return fail('有效期非法');
		return backend('ip_limit_preview', { ip: a.ip, up_mbps: int(a.up_mbps), down_mbps: int(a.down_mbps),
			mode: a.mode, ttl: int(a.ttl || 0) });
	}
};

methods.ip_limit_apply = {
	args: { ip: 'ip', up_mbps: 32, down_mbps: 32, mode: 'mode', ttl: 32, token: 'token' },
	call: function(req) {
		let a = req.args || {};
		if (!valid_ip(a.ip)) return fail('目标 IP 非法');
		if (!valid_rate(a.up_mbps) || !valid_rate(a.down_mbps)) return fail('限速值必须是 1-1000 的整数');
		if (!valid_mode(a.mode)) return fail('策略类型非法');
		if (a.ttl != null && !valid_int(a.ttl, 0, 86400)) return fail('有效期非法');
		if (a.token != null && a.token != '' && !valid_token(a.token)) return fail('确认令牌格式非法');
		return backend('ip_limit_apply', { ip: a.ip, up_mbps: int(a.up_mbps), down_mbps: int(a.down_mbps),
			mode: a.mode, ttl: int(a.ttl || 0), token: a.token || '' });
	}
};

methods.ip_limit_revoke = {
	args: { ip: 'ip', token: 'token' },
	call: function(req) {
		let a = req.args || {};
		if (!valid_ip(a.ip)) return fail('目标 IP 非法');
		if (a.token != null && a.token != '' && !valid_token(a.token)) return fail('确认令牌格式非法');
		return backend('ip_limit_revoke', { ip: a.ip, token: a.token || '' });
	}
};

// ---- 流量调度：全局带宽整形（CAKE / sqm UCI，V0.2.1）----
// 执行逻辑在 wrtafterai-mcp netsched 子命令；token 为文件型一次性令牌（跨进程有效）。
function valid_mbps(v) { return valid_int(v, 1, 1000); }
function valid_iface(s) { return type(s) == 'string' && match(s, /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/) != null; }

methods.qos_status = {
	call: function() { return backend('qos_status'); }
};

methods.qos_preview = {
	args: { interface: 'interface', up_mbps: 32, down_mbps: 32 },
	call: function(req) {
		let a = req.args || {};
		if (!valid_iface(a.interface)) return fail('WAN 出口名非法');
		if (!valid_mbps(a.up_mbps) || !valid_mbps(a.down_mbps)) return fail('总带宽必须是 1-1000 Mbps 的整数');
		return backend('qos_preview', { interface: a.interface, up_mbps: int(a.up_mbps), down_mbps: int(a.down_mbps) });
	}
};

methods.qos_apply = {
	args: { interface: 'interface', up_mbps: 32, down_mbps: 32, token: 'token' },
	call: function(req) {
		let a = req.args || {};
		if (!valid_iface(a.interface)) return fail('WAN 出口名非法');
		if (!valid_mbps(a.up_mbps) || !valid_mbps(a.down_mbps)) return fail('总带宽必须是 1-1000 Mbps 的整数');
		if (a.token != null && a.token != '' && !valid_token(a.token)) return fail('确认令牌格式非法');
		return backend('qos_apply', { interface: a.interface, up_mbps: int(a.up_mbps), down_mbps: int(a.down_mbps), token: a.token || '' });
	}
};

methods.qos_rollback = {
	args: { backup: 'backup', token: 'token' },
	call: function(req) {
		let a = req.args || {};
		if (a.backup != null && a.backup != '' && !valid_key(a.backup)) return fail('备份名格式非法');
		if (a.token != null && a.token != '' && !valid_token(a.token)) return fail('确认令牌格式非法');
		return backend('qos_rollback', { backup: a.backup || '', token: a.token || '' });
	}
};

return { 'wrtafterai_netsched': methods };
