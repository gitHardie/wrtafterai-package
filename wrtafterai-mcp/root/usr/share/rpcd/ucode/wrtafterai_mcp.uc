#!/usr/bin/env ucode

// WrtAfterAI MCP - LuCI 管理后端（ubus object: wrtafterai_mcp）
// token 的读写统一走 Go CLI：CLI 每次新进程读取 UCI，避免常驻 cursor 缓存旧配置。
// 明文密钥只在创建时返回一次。

'use strict';

import { popen, readfile } from 'fs';
import { cursor } from 'uci';

const PKG = 'wrtafterai-mcp';
const BIN = '/usr/bin/wrtafterai-mcp';
const INIT = '/etc/init.d/wrtafterai-mcp';

function fail(msg) {
	return { success: false, error: msg };
}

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

function valid_name(name) {
	// UCI 节名不允许短横线
	return type(name) == 'string' && match(name, /^[A-Za-z0-9_]{1,32}$/) != null && name != 'server';
}

function valid_level(level) {
	return level == 'readonly' || level == 'write';
}

function auto_name() {
	let r = run("head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \\n'");
	return 'agent_' + (r.code == 0 ? trim(r.out) : substr(sprintf('%08x', time()), -8));
}

function listen_port(uci) {
	let listen = uci.get(PKG, 'server', 'listen') || '0.0.0.0:8443';
	let parts = split(listen, ':');
	return parts[length(parts) - 1] || '8443';
}

function endpoint(uci) {
	let domain = uci.get(PKG, 'server', 'domain') || 'wrt.afterai';
	return 'http://' + domain + ':' + listen_port(uci) + '/mcp';
}

const methods = {};

// 列出全部 token；每次由 Go CLI 新进程读取 UCI，避免 cursor 缓存导致刷新后看不到新记录。
methods.token_list = {
	call: function() {
		let r = run(BIN + ' token list --json');
		if (r.code != 0)
			return fail('读取密钥列表失败：' + r.out);
		try {
			let data = json(r.out);
			return { success: true, tokens: data?.tokens || [] };
		}
		catch (e) {
			return fail('解析密钥列表失败：' + r.out);
		}
	}
};

// 生成新 token；名称留空自动生成，明文仅此一次回传。
methods.token_add = {
	args: { name: 'name', level: 'level' },
	call: function(req) {
		let name = req.args.name;
		let level = req.args.level || 'write';

		if (name == null || name == '')
			name = auto_name();
		if (!valid_name(name))
			return fail('名称须为 1-32 位字母、数字或下划线，且不能为 server');
		if (!valid_level(level))
			return fail('权限级别只能是 readonly 或 write');

		let r = run(BIN + ' token add ' + shell_quote(name) + ' ' + shell_quote(level));
		if (r.code != 0)
			return fail('生成失败：' + r.out);

		let m = match(r.out, /key\s*:\s*([0-9a-f]{64})/);
		if (!m)
			return fail('已生成但无法读取密钥：' + r.out);

		let uci = cursor();
		return {
			success: true,
			name: name,
			level: level,
			key: m[1],
			endpoint: endpoint(uci)
		};
	}
};

methods.token_revoke = {
	args: { name: 'name' },
	call: function(req) {
		let name = req.args.name;
		if (!valid_name(name))
			return fail('非法的 token 名称');

		let r = run(BIN + ' token revoke ' + shell_quote(name));
		if (r.code != 0)
			return fail('吊销失败：' + r.out);

		return { success: true, name: name };
	}
};

// 运行状态 + 接入地址 + 版本
methods.status = {
	call: function() {
		let pid = run('/bin/pidof wrtafterai-mcp');
		let uci = cursor();
		let port = listen_port(uci);
		let health = run('/usr/bin/wget -q -T 2 -O - ' + shell_quote('http://127.0.0.1:' + port + '/healthz'));
		let ver = run(BIN + ' version');

		// 配套 Skill 包信息（随固件安装，供 LuCI 下载区展示）
		let skill = null;
		let manifest = readfile('/www/luci-static/wrtafterai/skill/manifest.json');
		if (manifest) {
			try {
				skill = json(manifest);
				skill.url = '/luci-static/wrtafterai/skill/' + skill.file;
			}
			catch (e) {
				skill = null;
			}
		}

		return {
			success: true,
			running: pid.code == 0,
			healthy: health.code == 0 && trim(health.out) == 'ok',
			version: ver.code == 0 ? trim(ver.out) : 'unknown',
			enabled: uci.get(PKG, 'server', 'enabled') != '0',
			listen: uci.get(PKG, 'server', 'listen') || '0.0.0.0:8443',
			endpoint: endpoint(uci),
			skill: skill
		};
	}
};

methods.restart = {
	call: function() {
		let r = run(INIT + ' restart');
		return r.code == 0 ? { success: true } : fail('重启失败：' + r.out);
	}
};

return { 'wrtafterai_mcp': methods };
