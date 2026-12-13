'use strict';
'require view';
'require rpc';
'require ui';

/* ============================================================
 * AI 网关 · 交互落地 v0.1.15
 * 由 aigw-ux-prototype.html 的设计契约 1:1 落地为 LuCI view。
 * 设计契约：一个页面·两种模式·一套共享契约。
 *   progressBar() → Journey 总纲；manualCard() → Help Rail；
 *   render*()     → Active Step；新增 renderConsole() + ActionBar。
 * 后端 status 无需改动，仅前端消费现有字段。
 * ============================================================ */

/* ---- 后端 rpc：与 v0_1_2 完全一致，未改动后端 ---- */
const callStatus = rpc.declare({ object: 'wrtafterai_aigw', method: 'status' });
const callDiagnostics = rpc.declare({ object: 'wrtafterai_aigw', method: 'diagnostics' });
const callCandidates = rpc.declare({ object: 'wrtafterai_aigw', method: 'storage_candidates' });
const callPreview = rpc.declare({
	object: 'wrtafterai_aigw', method: 'preview',
	params: ['kind', 'dev', 'fstype', 'mount', 'action']
});
const callStorage = rpc.declare({
	object: 'wrtafterai_aigw', method: 'configure_storage',
	params: ['token', 'dev', 'fstype', 'mount']
});
const callAutoStorage = rpc.declare({
	object: 'wrtafterai_aigw', method: 'auto_storage', params: ['token']
});
const callSave = rpc.declare({
	object: 'wrtafterai_aigw', method: 'save_settings',
	params: ['port', 'image', 'listen_ip', 'hostname']
});
const callDeploy = rpc.declare({ object: 'wrtafterai_aigw', method: 'deploy', params: ['token'] });
const callUndeploy = rpc.declare({ object: 'wrtafterai_aigw', method: 'undeploy', params: ['token'] });
const callRollback = rpc.declare({ object: 'wrtafterai_aigw', method: 'rollback', params: ['token'] });
const callDockerUp = rpc.declare({ object: 'wrtafterai_aigw', method: 'docker_up' });
const callAccessCheck = rpc.declare({ object: 'wrtafterai_aigw', method: 'access_check' });
const callAccessDone = rpc.declare({ object: 'wrtafterai_aigw', method: 'access_done' });
const callContainerLogs = rpc.declare({ object: 'wrtafterai_aigw', method: 'container_logs', params: ['tail'] });
const callContainerAction = rpc.declare({ object: 'wrtafterai_aigw', method: 'container_action', params: ['token', 'action'] });
const callFixFirewall = rpc.declare({ object: 'wrtafterai_aigw', method: 'fix_firewall', params: ['token'] });
const callSetupStatus = rpc.declare({ object: 'wrtafterai_aigw', method: 'setup_status' });
const callSetupInit = rpc.declare({ object: 'wrtafterai_aigw', method: 'setup_init', params: ['token', 'username', 'password', 'mode'] });

/* ---- 设计契约：品牌色板 / 8 步定义（原型基础上增加第三阶段初始化） ---- */
const BRAND = [
	['墨', '#0B0E14', '底色与深色表面'], ['宣纸', '#F5F7FA', '浅色底与主文字'],
	['余烬橙', '#FF7A29', '当前步骤 · 主行动 · 强调'], ['青蓝', '#2DD4FF', '完成 · 正常 · 信息']
];

const STEPS = [
	{ id: 'env', phase: 1, name: 'Docker 就绪', sub: '环境检查',
	  title: '确认容器运行环境',
	  lead: 'Docker 已随固件内置。系统检测到守护进程未运行，只需一键拉起，不会改动网络、防火墙或其它服务。',
	  action: '启动 Docker', gateKey: 'envStarted',
	  help: { what: '检查 docker / dockerd 是否内置并正常运行。固件把它作为编译依赖，不在运行时安装。',
	    why: '容器是 AI 网关的运行载体；没有它后续分区和部署都无从谈起。',
	    tips: ['不会执行 apk add', '若显示未内置，说明刷的不是完整版固件', '失败时先看系统日志，不要反复重启'],
	    links: ['系统 → 启动项', '系统 → 日志'] } },

	{ id: 'storage', phase: 1, name: '独立数据分区', sub: '镜像与数据',
	  title: '给 Docker 一个独立数据分区',
	  lead: '镜像、数据库与日志不能放进 4G 系统分区。系统优先使用磁盘上未分配的空间，不改动任何已有分区。',
	  action: '启用数据分区', gateKey: 'storageApplied',
	  help: { what: '把 Docker 数据目录从 overlay 迁到独立分区，并写入 fstab、设置 dockerd data_root。',
	    why: '4G 系统分区会被镜像和数据库迅速撑满，且升级时数据会被覆盖。',
	    tips: ['优先使用系统盘尾部未分配空间，不删除任何已有分区', '已有 /mnt/data 时直接复用，不重复建分区',
	      '选用现成分区会清空其上全部数据，且不可恢复', '不要选择 4G 系统分区、/boot 与可移动盘'], links: ['系统 → 磁盘管理'] } },

	{ id: 'config', phase: 1, name: '端口与密钥', sub: '部署参数',
	  title: '确认端口、镜像与访问参数',
	  lead: '所有字段都已按推荐值预填，直接下一步即可。会话密钥自动生成并以 0600 保存在独立分区。',
	  gateKey: 'configValid',
	  help: { what: '设置仅监听 LAN 的端口、官方镜像、可选主机名。',
	    why: '只监听 LAN 可避免网关暴露到 WAN；主机名让局域网内可用好记的地址访问。',
	    tips: ['监听 IP 留空＝自动使用 LAN 地址', '端口 3000 为推荐值，被占用时再改',
	      '上游模型 API Key 不在此填写，部署后到网关后台加'], links: ['网络 → 接口'] } },

	{ id: 'deploy', phase: 1, name: '部署容器', sub: '拉取与启动',
	  title: '部署 New API 容器',
	  lead: '接下来会拉取镜像、启动容器并做健康检查。任一步失败会自动删除新容器并恢复原容器，全程不影响路由器网络。',
	  action: '预览并部署', gateKey: 'deployDone',
	  help: { what: '以事务方式执行：预检 → 拉镜像 → 配置 LAN 放行 → 启动 → 健康检查 → 失败回滚。',
	    why: '部署是最容易出问题的环节，需要事务与 watchdog 兜底，保证失败可恢复。',
	    tips: ['期间不要断电', '进度自动刷新，无需手动反复点', '只放行 LAN 到网关端口，不开放 WAN'],
	    links: ['Docker 日志'] } },

	{ id: 'access', phase: 2, name: '访问地址', sub: '客户端入口',
	  title: '确定客户端用什么地址访问',
	  lead: '网关已在 LAN 内运行。默认使用 LAN IP + 端口；可选填主机名，由 dnsmasq 解析，局域网内输入好记地址即可。',
	  gateKey: 'accessChoice',
	  help: { what: '确认 Base URL 与管理后台地址的呈现方式，并写入可选的本地主机名解析。',
	    why: '这一步决定交付给客户端的链接形态，直接影响后续所有应用的配置。',
	    tips: ['部署时会自动添加 LAN → Docker 的窄放行规则', '主机名写入 dnsmasq 本地记录，可随时改',
	      '改了端口会同步更新放行规则的端口'], links: ['网络 → DHCP/DNS'] } },

	{ id: 'check', phase: 2, name: '接入自检', sub: '端口 / HTTP / LAN',
	  title: '验证网关可被正常访问',
	  lead: '自检会检查端口监听、本机 HTTP 返回与 LAN → Docker 放行规则。三项都通过才允许生成交付链接。',
	  action: '运行接入自检', gateKey: 'checkPassed',
	  help: { what: '只读探测：端口监听 + 本机 HTTP 200 + LAN → Docker TCP 放行规则。',
	    why: '容器已运行且本机能访问，不代表局域网客户端能访问；放行规则是最后一公里。',
	    tips: ['自检是只读的，不会改动任何配置', '未通过时先确认容器、端口与放行规则', '放行规则由部署阶段自动写入'],
	    links: ['状态 → 实时流量'] } },

	{ id: 'setup', phase: 3, name: '初始化网关', sub: '管理员与使用模式',
	  title: '初始化网关本身，而不只是跑起容器',
	  lead: '容器已运行，但 New API 还需要创建管理员账号并选择使用模式。这里一次做完，不用跳到后台再走一遍向导。',
	  action: '初始化网关', gateKey: 'setupDone',
	  help: { what: '调用镜像自带的 /api/setup 创建管理员账号，并写入自用/演示模式。',
	    why: '只部署容器不等于开箱可用：没有管理员账号就无法配置渠道、令牌与模型。',
	    tips: ['密码只在本次请求中发送，路由器与日志都不保存', '初始化是一次性操作，完成后接口会拒绝重复执行',
	      '若镜像版本不支持该接口，可直接打开后台按其向导完成'], links: ['网关管理后台'] } },

	{ id: 'deliver', phase: 3, name: '交付链接', sub: '完成',
	  title: '网关已就绪，复制地址去用吧',
	  lead: '把客户端的 OpenAI 兼容 Base URL 指向下面地址，请求经过网关后才会产生真实的 Token 用量与成本数据。',
	  gateKey: 'delivered',
	  help: { what: '交付统一 Base URL、管理后台地址与可选的主机名地址。',
	    why: '配置向导到此结束，之后你会长期停留在管理中心查看状态和运维。',
	    tips: ['用上一步创建的管理员账号登录后台', '在后台为应用生成受控子令牌与配额',
	      '用量看板可看到调用与费用归因'], links: ['网关管理后台'] } }
];

/* ---- 前端状态：由后端 stage 驱动 ---- */
let state = {
	mode: 'wizard', step: 0, progress: 0, theme: 'dark', userToggled: false,
	stage: 'no_docker', deploying: false, deployPct: 0, error: '', diag: {},
	jobStage: '', jobStart: 0, jobHint: '', jobTs: 0,
	storageChoice: 'auto', manualDev: '', manualFstype: 'f2fs', manualMount: '/mnt/data',
	port: '3000', image: 'calciumion/new-api:latest', listen: '', hostname: '',
	dockerInstalled: false, dockerRunning: false, dataRoot: '', dataMount: '/mnt/data', dataOnOverlay: true,
	container: 'wrtafterai-newapi', containerState: 'absent', containerIp: '', containerPorts: '',
	containerImage: '', containerStatus: '', containerRestart: '', firewallRule: false,
	baseUrl: '', adminUrl: '', hostUrl: '',
	candidates: [], freeTail: null,
	reconfiguring: false, checkResult: null,
	// New API 自身初始化状态：容器起来 ≠ 管理员账号已创建
	setupStatus: false, setupAvailable: false, setupRootInit: false, setupReason: '', setupVerified: false,
	setupDatabase: '', setupPassword: '', setupError: '',
	opBusy: false
};

/* 自动创建是否可用：系统盘尾部有 ≥8G 未分配空间（与后端 free_ok 口径一致） */
function storageAutoAvail() {
	const ft = state.freeTail || {};
	return String(ft.free_ok) === '1' && (parseInt(ft.free_gb || '0', 10) || 0) >= 8;
}
/* 是否走「格式化现成分区」路径：用户明确改选，或自动路径不可用时 */
function storageUseManual() {
	return state.storageChoice === 'manual' || !storageAutoAvail();
}
/* 从候选里挑「最安全」的分区：空白分区 > 内置非可移动 > SSD > 容量。
   容量最大常是外接大盘或存资料的旧盘，不能作为默认推荐。 */
function pickSafestCandidate(cands) {
	if (!cands || !cands.length) return '';
	const score = c => {
		let s = 0;
		if (String(c.has_fs) !== '1') s += 100;
		if (String(c.removable) !== '1') s += 50;
		if (String(c.rotational) === '0') s += 10;
		const n = parseInt(String(c.size || '').replace(/[^0-9]/g, ''), 10) || 0;
		return s + Math.min(n, 4096) / 100000;
	};
	const arr = cands.slice().sort((a, b) => score(b) - score(a));
	return arr[0] && arr[0].dev ? arr[0].dev : '';
}

let E0 = null, shadow = null, timer = null, ticker = null;
/* 只更新「已用 N 秒」这一小段文本，不重绘整个页面 */
function tick() {
	if (!shadow) return;
	const nodes = shadow.querySelectorAll('[data-since]');
	for (let i = 0; i < nodes.length; i++) {
		const v = elapsedText(nodes[i].dataset.since);
		if (v && nodes[i].textContent !== v) nodes[i].textContent = v;
	}
}

/* stage → 进度索引（0..8，8=全部完成；第 6 步是网关自身初始化） */
function progressForStage(stage) {
	return { 'no_docker': 0, 'docker_down': 0, 'need_storage': 1,
		'need_deploy': 2, 'busy': 3, 'failed': 3,
		'access_setup': 4, 'ready': 8 }[stage];
}
/* 后端 job 阶段 -> 前端可读进度：每一步都有标题、说明与对应的步骤位 */
const JOB_UI = {
	queued:            { i: 0, t: '正在预检环境', d: '检查 Docker、端口占用与数据目录是否就绪' },
	formatting:        { i: 0, t: '正在格式化数据分区', d: '创建文件系统，通常在 10 秒内完成' },
	mounting:          { i: 0, t: '正在挂载数据分区', d: '写入 fstab 并挂载到目标路径' },
	restarting_docker: { i: 0, t: '正在重启 Docker', d: '让 Docker 使用新的数据目录' },
	pulling:           { i: 1, t: '正在拉取镜像', d: '首次拉取通常 1–5 分钟，取决于带宽；已下载的层不会重复下载' },
	starting:          { i: 2, t: '正在启动容器', d: '创建容器、挂载数据卷、注入会话密钥' },
	health_check:      { i: 3, t: '正在健康检查', d: '每 2 秒探测一次，最多等待 60 秒' },
	rollback:          { i: 4, t: '正在回滚', d: '恢复原有容器与配置，网络不受影响' }
};
function jobUI(stage) {
	return JOB_UI[stage] || { i: 0, t: '正在部署', d: '等待后端返回最新进度' };
}
/* 已用时长：后端在任务开始时写入 start，前端每秒刷新一次文案 */
function elapsedText(ts) {
	const start = Number(ts || 0);
	if (!start) return '';
	const s = Math.max(0, Math.floor(Date.now() / 1000) - start);
	if (s < 60) return `已用 ${s} 秒`;
	const m = Math.floor(s / 60);
	if (m < 60) return `已用 ${m} 分 ${s % 60} 秒`;
	return `已用 ${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}
function deployPctForJob(job) {
	return { queued: 8, formatting: 20, mounting: 32, restarting_docker: 44,
		pulling: 62, starting: 80, health_check: 94, rollback: 100 }[job] || 6;
}

/* ---- 工具 ---- */
function $(id) { return shadow ? shadow.getElementById(id) : null; }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>\"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function toast(t) {
	const e = $('wa-toast'); if (!e) return;
	e.textContent = t; e.classList.add('show');
	clearTimeout(e._t); e._t = setTimeout(() => e.classList.remove('show'), 2000);
}

/* ---- 长耗时操作的可视状态 ----
   一键修复/容器操作/初始化都要等后端（fw4 reload、docker、HTTP）返回，
   点击后必须立刻给出「正在做什么 + 已用多久」，不能只弹一个 toast 然后像没反应。 */
let opBox = null, opTicker = null;
function showOp(title, hint) {
	closeOp();
	state.opBusy = true;
	const box = document.createElement('div');
	box.className = 'opmask';
	box.innerHTML = `<div class="opbox">
		<div class="oph"><span class="spin"></span><b>${esc(title)}</b></div>
		<div class="ophint">${esc(hint)}</div>
		<div class="opline"><i></i></div>
		<div class="opfoot"><span class="opelapsed">已用 0 秒</span><span>请勿关闭页面或断电</span></div>
	</div>`;
	(shadow || document.body).appendChild(box);
	opBox = box;
	const t0 = Date.now();
	const tickOp = () => {
		const s = Math.floor((Date.now() - t0) / 1000), el = box.querySelector('.opelapsed');
		if (el) el.textContent = s < 60 ? `已用 ${s} 秒` : `已用 ${Math.floor(s / 60)} 分 ${s % 60} 秒`;
	};
	opTicker = setInterval(tickOp, 1000);
	tickOp();
	return {
		note(text) { const e = box.querySelector('.ophint'); if (e) e.textContent = text; },
		close() { closeOp(); }
	};
}
function closeOp() {
	if (opTicker) { clearInterval(opTicker); opTicker = null; }
	if (opBox && opBox.parentNode) opBox.parentNode.removeChild(opBox);
	opBox = null; state.opBusy = false;
}
/* LuCI 的 RPC 默认 20 秒超时，而 rpcd 允许 30 秒、fw4 reload 本身可能十几秒。
   仅对这类长调用临时放宽到 90 秒；调用发起后立即恢复全局值，不影响其它请求。 */
function longRpc(fn) {
	const old = (typeof L !== 'undefined' && L.env) ? L.env.rpctimeout : undefined;
	try {
		if (typeof L !== 'undefined' && L.env) L.env.rpctimeout = 90;
		return Promise.resolve(fn());
	} finally {
		if (typeof L !== 'undefined' && L.env) L.env.rpctimeout = old;
	}
}
/* 只在浏览器本地生成一次，避免每次重绘都换掉用户正在看的密码 */
function genSetupPassword() {
	const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789@#%+_-';
	let s = '';
	for (let i = 0; i < 16; i++) s += chars.charAt(Math.floor(Math.random() * chars.length));
	return s;
}
function rpcErrText(o) {
	if (!o) return '未知错误';
	if (typeof o === 'string') return o;
	const t = o.error || o.message || o.text || o.data;
	const v = t ? String(t) : JSON.stringify(o);
	return (v === '[object Object]' || v === '{}') ? String(o) : v;
}
function isTimeout(e) {
	const s = String((e && (e.message || e.text)) || e || '').toLowerCase();
	return s.indexOf('timeout') >= 0 || s.indexOf('超时') >= 0 || s.indexOf('request timeout') >= 0;
}
/* 前端若真的先超时，不再只报失败：后端可能仍在收尾，改为轮询真实状态直到条件成立。 */
function waitBackend(predicate, okMsg, failMsg) {
	return new Promise(resolve => {
		let n = 0;
		const check = () => {
			n++;
			callStatus().then(res => {
				if (predicate(res || {})) { closeOp(); toast(okMsg); refresh(); resolve(true); return; }
				if (n >= 30) { closeOp(); toast(failMsg); resolve(false); return; }
				setTimeout(check, 2000);
			}).catch(() => {
				if (n >= 30) { closeOp(); toast(failMsg); resolve(false); return; }
				setTimeout(check, 2000);
			});
		};
		setTimeout(check, 1000);
	});
}
/* 复制：http 访问下没有 Clipboard API 权限，必须用 execCommand 兜底，
   再不行就弹出全选文本框让用户按 Ctrl+C —— 不能假装「已复制」。 */
function copyLegacy(text) {
	try {
		const ta = document.createElement('textarea');
		ta.value = text;
		ta.setAttribute('readonly', '');
		ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;';
		document.body.appendChild(ta);
		ta.focus(); ta.select();
		ta.setSelectionRange(0, ta.value.length);
		const ok = document.execCommand('copy');
		document.body.removeChild(ta);
		return !!ok;
	} catch (e) { return false; }
}
function showCopyPanel(text) {
	const old = document.getElementById('wa-copypanel');
	if (old) old.remove();
	const p = document.createElement('div');
	p.id = 'wa-copypanel';
	p.style.cssText = 'position:fixed;inset:0;z-index:99999;background:rgba(4,6,10,.72);display:flex;align-items:center;justify-content:center;padding:24px';
	const box = document.createElement('div');
	box.style.cssText = 'width:min(680px,100%);background:#0f141c;border:1px solid #2a3444;border-radius:12px;padding:16px;box-shadow:0 20px 60px rgba(0,0,0,.55)';
	const h = document.createElement('div');
	h.textContent = '浏览器不允许网页直接写剪贴板（当前是 http 访问）。内容已全选，按 Ctrl+C 复制。';
	h.style.cssText = 'font:12.5px/1.65 system-ui,-apple-system,sans-serif;color:#9fb0c6;margin-bottom:10px';
	const ta = document.createElement('textarea');
	ta.value = text;
	ta.style.cssText = 'width:100%;height:220px;background:#080b10;color:#d7e2f0;border:1px solid #22303f;border-radius:8px;padding:10px;font:11.5px/1.55 ui-monospace,Consolas,monospace;resize:vertical';
	const bar = document.createElement('div');
	bar.style.cssText = 'display:flex;justify-content:flex-end;margin-top:10px';
	const close = document.createElement('button');
	close.type = 'button';
	close.textContent = '关闭';
	close.style.cssText = 'padding:6px 16px;border-radius:8px;border:1px solid #2a3444;background:#161d27;color:#d7e2f0;cursor:pointer';
	close.onclick = () => p.remove();
	bar.appendChild(close);
	box.appendChild(h); box.appendChild(ta); box.appendChild(bar);
	p.appendChild(box);
	p.addEventListener('click', e => { if (e.target === p) p.remove(); });
	document.body.appendChild(p);
	ta.focus(); ta.select();
}
function copy(t) {
	const text = String(t == null ? '' : t);
	const okMsg = () => toast(text.length > 24 ? '已复制到剪贴板' : '已复制：' + text);
	const fallback = () => { if (copyLegacy(text)) { okMsg(); return true; } return false; };
	if (window.isSecureContext && navigator.clipboard && navigator.clipboard.writeText) {
		navigator.clipboard.writeText(text).then(okMsg).catch(() => { if (!fallback()) showCopyPanel(text); });
		return;
	}
	if (!fallback()) showCopyPanel(text);
}
function diagnosticsText() {
	const d = state.diag || {};
	const keys = Object.keys(d).filter(k => /^log_\d+$/.test(k)).sort();
	return ['失败原因：' + (state.error || d.job_error || '未知'),
		'失败阶段：' + (d.job_stage || '未知'),
		'镜像：' + (d.image || state.image),
		'容器：' + (d.container || ''),
		'', '执行记录：', ...keys.map(k => d[k]),
		'', '排查命令：', d.cmd_pull || '', d.cmd_logs || '', d.cmd_inspect || ''
	].filter(x => x !== undefined).join('\n');
}
function baseUrl() { return state.baseUrl || ('http://' + (state.listen || '192.168.31.100') + ':' + state.port + '/v1'); }
function adminUrl() { return state.adminUrl || ('http://' + (state.listen || '192.168.31.100') + ':' + state.port); }
function hostUrl() { return state.hostUrl || ('http://' + (state.hostname || 'ai') + ':' + state.port); }

/* ---- 条件门禁：决定主 CTA 是否高亮（基于 progress + 真实状态） ---- */
function gateOf(i) {
	// 初始化步只看网关真实状态：progress 旧值/控制台跳回都不能把未初始化标成已完成
	if (STEPS[i] && STEPS[i].gateKey === 'setupDone') {
		if (state.setupStatus) return { ok: true, msg: '网关已初始化，管理员账号可登录' };
		if (state.setupError) return { ok: false, msg: '初始化失败：' + state.setupError };
		if (!state.setupAvailable) return { ok: false, msg: '读不到网关初始化状态，已阻止提交：' + (state.setupReason || '请先恢复容器与网络后重新检测') };
		if (state.setupRootInit) return { ok: false, msg: '检测到半初始化（数据库已有管理员但未标记完成），需先处理已有账号' };
		return { ok: false, msg: '请填写用户名与密码，点「初始化网关」创建管理员' };
	}
	if (i < state.progress) return { ok: true, msg: '本步已完成，可以继续' };
	if (i !== state.progress) return { ok: false, msg: '请先完成前面的步骤' };
	const s = STEPS[i], k = s.gateKey;
	if (state.stage === 'no_docker' && i === 0) return { ok: false, msg: '当前镜像未内置 Docker，请换用完整版固件' };
	if (state.stage === 'failed' && i === 3) return { ok: false, msg: '上次操作已回滚，请先重试部署' };
	// 自检步：重新配置时或首次到位时，必须以真实自检结果为准，不能凭 progress 放行。
	if (k === 'checkPassed') {
		const r = state.checkResult;
		if (r && r.listen_ok && r.http_ok && r.firewall_ok) return { ok: true, msg: '自检通过：端口 / HTTP / LAN 放行均正常' };
		return { ok: false, msg: r ? '自检未通过，请修复下方标红项' : '请先运行接入自检' };
	}
	if (k === 'configValid') {
		const p = Number(state.port);
		return (p > 0 && p <= 65535) ? { ok: true, msg: '参数有效，可以继续' } : { ok: false, msg: '端口需为 1-65535 的数字' };
	}
	if (k === 'accessChoice') return { ok: true, msg: '地址方案已选好，可以继续' };
	if (k === 'setupDone') {
		if (state.setupStatus) return { ok: true, msg: '网关已初始化，管理员账号可登录' };
		if (!state.setupAvailable) return { ok: false, msg: '读不到网关初始化状态，已阻止提交：' + (state.setupReason || '请先恢复容器与网络后重新检测') };
		if (state.setupRootInit) return { ok: false, msg: '检测到半初始化（数据库已有管理员但未标记完成），需先处理已有账号' };
		return { ok: false, msg: '请填写用户名与密码，点「初始化网关」创建管理员' };
	}
	if (k === 'delivered') return { ok: true, msg: '全部完成，可以进入管理中心' };
	return { ok: false, msg: '先执行「' + (s.action || '本步操作') + '」' };
}

/* ---- Journey 总纲（一块式，三阶段 8 步） ---- */
function journeyHTML() {
	if (state.mode === 'console') return '';
	const idx = state.progress;
	const groups = [
		{ label: '阶段一', desc: '完成 Docker 部署', steps: STEPS.slice(0, 4), off: 0 },
		{ label: '阶段二', desc: '配置可访问地址', steps: STEPS.slice(4, 6), off: 4 },
		{ label: '阶段三', desc: '初始化并交付使用', steps: STEPS.slice(6), off: 6 }
	];
	let h = `<div class="card journey">
		<div class="journey-head">
			<div><span class="eyebrow">部署总纲</span><h2 style="margin-top:3px">一条流程，三个阶段</h2></div>
			<div class="bar" style="margin-left:auto"><i style="width:${Math.round(idx / 8 * 100)}%"></i></div>
			<span class="meta">${Math.min(idx, 8)} / 8 已完成</span>
		</div>`;
	for (const g of groups) {
		h += `<div class="phase"><div class="phase-label"><b>${g.label}</b><span>${g.desc}</span><i></i></div>
			<div class="track ${g.off === 0 ? 'g1' : 'g2'}">`;
		g.steps.forEach((s, j) => {
			const n = g.off + j, cls = n < idx ? 'done' : (n === idx ? 'active' : 'todo');
			h += `<button class="node ${cls}" data-act="step" data-i="${n}">
				<div class="top"><span class="dot">${cls === 'done' ? '✓' : n + 1}</span>
					<small>${cls === 'done' ? '已完成' : (cls === 'active' ? '进行中' : '待开始')}</small></div>
				<b>${s.name}</b></button>`;
		});
		h += `</div></div>`;
	}
	return h + `</div>`;
}

/* ---- 活动步骤卡内容 ---- */
function stepBody(s, i) {
	if (s.id === 'env') {
		const running = state.dockerRunning;
		return `<div class="opts">
			<div class="opt ${running ? 'on' : ''}" data-act="env">
				<span class="radio">✓</span><div class="body">
					<b>${state.dockerInstalled ? '一键启动 Docker' : 'Docker 未内置'} ${state.dockerInstalled ? '<span class="tag-rec">推荐 · 已为你选好</span>' : ''}</b>
					<p>${state.dockerInstalled
						? '检测到 dockerd 已内置但当前未运行。点击主按钮只会重启守护进程，不改动任何网络或防火墙配置。'
						: '当前镜像未包含 docker / dockerd。请保留编译包或换用完整版固件；本页不会执行 apk add。'}</p>
				</div></div>
			</div>
			<div class="checks">
				<div class="chk ${state.dockerInstalled ? 'ok' : 'pending'}"><span class="s">${state.dockerInstalled ? '✓' : '○'}</span>Docker 已内置 <small>完整版固件</small></div>
				<div class="chk ${running ? 'ok' : 'pending'}"><span class="s">${running ? '✓' : '○'}</span>dockerd 正在运行 <small>${running ? '已就绪' : '待启动'}</small></div>
			</div>`;
	}
	if (s.id === 'storage') {
		const cands = state.candidates || [];
		const ft = state.freeTail || {};
		const tailGb = parseInt(ft.free_gb || '0', 10) || 0;
		const autoAvail = storageAutoAvail();
		const useManual = storageUseManual();
		const picked = cands.find(c => c.dev === state.manualDev)
			|| cands.find(c => c.dev === pickSafestCandidate(cands));
		let scanLine, mainCard, manualBlock = '';

		if (!state.dataOnOverlay) {
			scanLine = `<div class="chk ok"><span class="s">✓</span>数据分区已挂载在 <b>${esc(state.dataMount || '/mnt/data')}</b> <small>Docker 只占用其中的 docker/ 子目录，其余空间可自由使用 · 无需重新分区</small></div>`;
		} else if (autoAvail) {
			scanLine = `<div class="chk ok"><span class="s">✓</span>系统盘尾部检测到 <b>${tailGb} GB</b> 未分配空间 <small>可直接建成数据分区，不影响任何已有分区与其它磁盘</small></div>`;
		} else if (cands.length) {
			scanLine = `<div class="chk pending"><span class="s">○</span>系统盘尾部没有可用的未分配空间，检测到 ${cands.length} 块未挂载的现成分区 <small>选用现成分区需要格式化</small></div>`;
		} else {
			scanLine = `<div class="chk pending"><span class="s">○</span>没有可用的未分配空间，也没有可用的现成分区 <small>请接入一块 ≥8G 的磁盘，或在系统 → 磁盘管理中留出空间</small></div>`;
		}

		if (!state.dataOnOverlay) {
			mainCard = `<div class="opt on"><span class="radio">✓</span><div class="body">
				<b>数据分区已就绪 <span class="tag-rec">无需重新分区</span></b>
				<p>数据分区挂在 <b>${esc(state.dataMount || '/mnt/data')}</b>，Docker 只使用其中的 <b>docker/</b> 子目录，其余空间你可以自由建文件夹。可以直接进入下一步。</p>
			</div></div>`;
		} else if (autoAvail) {
			mainCard = `<div class="opt ${useManual ? '' : 'on'}" data-act="st" data-v="auto"><span class="radio">${useManual ? '○' : '✓'}</span><div class="body">
				<b>自动创建 /mnt/data <span class="tag-rec">推荐 · 零决策</span></b>
				<p>只使用系统盘尾部 ${tailGb} GB 未分配空间，格式化为 f2fs 并挂载到 <b>/mnt/data</b>。分区里会建一个 <b>docker/</b> 子目录给 Docker 用，其余空间留给你自己——建文件夹、放备份都可以。不删除任何已有分区，不改动其它硬盘。</p>
			</div></div>
			<div class="opt ${useManual ? 'on' : ''}" data-act="st" data-v="manual"><span class="radio">${useManual ? '✓' : '○'}</span><div class="body">
				<b>手动配置分区 <span class="tag-rec">多硬盘 / 自定义</span></b>
				<p>系统推荐不一定适合所有设备。可指定检测到的分区、文件系统和挂载点；所选分区会被格式化，请谨慎选择。</p>
			</div></div>`;
		} else if (cands.length) {
			mainCard = `<div class="opt on"><span class="radio">✓</span><div class="body">
				<b>手动配置分区 <span class="tag-rec">需要你确认</span></b>
				<p>系统盘尾部没有可用空间。请从检测到的现成分区中指定设备、文件系统和挂载点；所选分区会被格式化。</p>
			</div></div>`;
		} else {
			mainCard = `<div class="opt on"><span class="radio">○</span><div class="body">
				<b>暂无可用空间</b><p>自动创建与手动配置当前都不可用。接入硬盘或留出空间后，点「重新检测」。</p>
			</div></div>`;
		}

		if (cands.length) {
			const optHtml = cands.map(c => {
				const sel = (picked && c.dev === picked.dev) ? ' selected' : '';
				const tags = [];
				if (String(c.has_fs) === '1') tags.push('已有 ' + esc(c.fstype || '文件系统') + '（可能含数据）');
				else tags.push('空白');
				if (String(c.removable) === '1') tags.push('可移动盘');
				if (String(c.is_sysdisk) === '1') tags.push('系统盘');
				if (String(c.rotational) === '0') tags.push('SSD');
				return `<option value="${esc(c.dev)}"${sel}>${esc(c.dev)} · ${esc(c.size || '?')} · ${esc(c.disk || '?')} · ${tags.join(' / ')}</option>`;
			}).join('');
			let risk = '';
			if (picked) {
				const movWarn = String(picked.removable) === '1'
					? '该盘为可移动设备，移除或掉线后 Docker 与 AI 网关将不可用。' : '';
				risk = `<div class="rail-note" style="border-color:var(--ember);background:var(--emberSoft);margin-top:12px">
					选中 <b>${esc(picked.dev)}</b>（${esc(picked.size || '?')} · 所在磁盘 ${esc(picked.disk || '?')}${picked.label ? ' · 卷标 ' + esc(picked.label) : ''}）后，将清空该分区上的<b>全部数据</b>并格式化为 <b>${esc(state.manualFstype)}</b>，<b>数据不可恢复</b>；失败回滚只恢复配置，不恢复被格式化的数据。${movWarn}
				</div>`;
			}
			const back = (autoAvail && useManual)
				? `<div style="margin-top:10px"><button class="btn" type="button" data-act="st" data-v="auto">回到自动创建（推荐）</button></div>` : '';
			manualBlock = `<details class="advanced"${(autoAvail && !useManual) ? '' : ' open'}>
				<summary>手动配置分区（会格式化，需确认）</summary>
				<div class="adv-body"><div class="fieldrow">
					<div class="field"><label>现成分区</label>
						<select id="manualDev">${optHtml}</select>
						<div class="hint">默认按最安全选择：空白分区优先，其次内置盘、SSD；容量只作次要参考。多硬盘场景可在这里改选。</div></div>
					<div class="field"><label>文件系统</label>
						<select id="manualFs"><option value="f2fs"${state.manualFstype === 'f2fs' ? ' selected' : ''}>f2fs（推荐）</option><option value="ext4"${state.manualFstype === 'ext4' ? ' selected' : ''}>ext4</option></select>
						<div class="hint">f2fs 更适合闪存；ext4 兼容性更好。</div></div>
					<div class="field"><label>挂载点</label><input id="manualMount" value="${esc(state.manualMount)}" placeholder="/mnt/data">
						<div class="hint">以 /mnt/ 开头，只能含字母、数字、连字符、下划线。分区会挂到这里，Docker 数据放在其下的 docker/，顶层空间随你使用。</div></div>
					<div class="field"><label>当前数据目录</label><input value="${esc(state.dataRoot || '/opt/docker')}" readonly></div>
				</div>${risk}${back}</div>
			</details>`;
		} else if (autoAvail || useManual) {
			manualBlock = `<details class="advanced"${useManual ? ' open' : ''}>
				<summary>手动配置分区（自定义）</summary>
				<div class="adv-body"><div class="rail-note">当前没有检测到可用的现成分区，因此暂时无法手动指定设备。多硬盘场景请先接入硬盘并点「重新检测」；系统只会列出 ≥8G、未挂载的有效分区候选。</div></div>
			</details>`;
		}

		return `<div class="checks" style="margin-bottom:14px">
				<div class="chk ${state.dataOnOverlay ? 'pending' : 'ok'}"><span class="s">${state.dataOnOverlay ? '○' : '✓'}</span>当前 Docker 数据目录：${esc(state.dataRoot || '/opt/docker')} <small>${state.dataOnOverlay ? '仍在系统分区' : '已在独立分区'}</small></div>
				${scanLine}
			</div><div class="opts">${mainCard}</div>${manualBlock}`;
	}
	if (s.id === 'config') {
		return `<div class="fieldrow">
			<div class="field"><label>监听 IP <span class="tag-rec">推荐 · 留空自动</span></label>
				<input id="fListen" value="${esc(state.listen)}" placeholder="留空自动使用 LAN 地址">
				<div class="hint">网关只监听 LAN，不会向 WAN 开放。</div></div>
			<div class="field"><label>端口 <span class="tag-rec">推荐</span></label>
				<input id="fPort" value="${esc(state.port)}"><div class="hint">3000 为推荐值；被占用时再改。</div></div>
			<div class="field"><label>New API 镜像 <span class="tag-rec">官方默认</span></label>
				<input id="fImage" value="${esc(state.image)}"></div>
			<div class="field"><label>可选主机名 <span class="tag-rec">推荐</span></label>
				<input id="fHost" value="${esc(state.hostname)}" placeholder="留空则只用 IP 访问">
				<div class="hint">写入 dnsmasq 本地解析，可用 http://ai:3000 访问。</div></div>
		</div>
		<div class="rail-note">会话密钥由系统自动生成并以 0600 保存在独立数据分区；上游模型服务商的 API Key 不在此填写，部署完成后到网关后台添加。</div>`;
	}
	if (s.id === 'deploy') {
		if (state.stage === 'failed') {
			const d = state.diag || {};
			const keys = Object.keys(d).filter(k => /^log_\d+$/.test(k)).sort();
			const logs = keys.map(k => String(d[k])).filter(Boolean).slice(-16).join('\n');
			const cmds = [d.cmd_pull, d.cmd_logs, d.cmd_inspect].filter(Boolean)
				.map(c => '$ ' + c).join('\n');
			return `<div class="rail-note" style="border-color:var(--ember);background:var(--emberSoft)">
					<b>部署失败，已自动回滚</b><br>${esc(state.error || '后端未提供失败原因，请展开下方执行记录')}。
					路由器网络与其它服务不受影响。
				</div>
				<details class="advanced" open style="margin-top:12px">
					<summary>执行记录与排查命令</summary>
					<div class="adv-body">
						<div style="font-size:11.5px;color:var(--text3);margin-bottom:8px">失败阶段：${esc(d.job_stage || '未知')} · 镜像：${esc(d.image || state.image)} · 容器：${esc(d.container || '')}</div>
						<pre style="margin:0;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-all;font:11px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--text2)">${esc(logs || '暂无事务日志')}</pre>
						<div style="font-size:11px;color:var(--text3);margin:12px 0 6px">可在「状态 → 系统日志」执行的只读排查命令：</div>
						<pre style="margin:0;white-space:pre-wrap;word-break:break-all;font:11px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace;color:var(--text2)">${esc(cmds || '$ docker ps -a')}</pre>
						<div style="margin-top:10px"><button class="btn" type="button" data-act="copydiag">复制诊断信息</button></div>
					</div>
				</details>
				<div class="busylist"><span class="done">预检</span><span class="done">备份</span><span>回滚完成</span></div>`;
		}
		if (state.deploying) {
			const ui = jobUI(state.jobStage);
			const rolling = state.jobStage === 'rollback';
			const chips = ['预检', '拉取镜像', '启动容器', '健康检查', rolling ? '回滚中' : '完成'];
			const list = chips.map((n, k) =>
				`<span class="${k < ui.i ? 'done' : (k === ui.i ? 'on' : '')}">${k < ui.i ? '✓ ' : ''}${n}</span>`).join('');
			const hint = state.jobHint ? `<div class="busyout"><span>docker</span><code>${esc(state.jobHint)}</code></div>` : '';
			return `<div class="busybox">
				<div class="busyhead">
					<span class="spin"></span><b>${esc(ui.t)}</b>
					<span class="elapsed" data-since="${state.jobStart || 0}">${elapsedText(state.jobStart)}</span>
				</div>
				<div class="busybar"><i class="${ui.i >= 4 ? '' : 'indet'}" style="width:${state.deployPct}%"></i></div>
				<div class="busylist">${list}</div>
				<div class="busyhint">${esc(ui.d)}</div>
				${hint}
				<p class="busyfoot">进度每 2.5 秒自动刷新；失败会自动回滚，期间请勿断电，也不需要重复点击。</p>
			</div>`;
		}
		return `<div class="opts">
			<div class="opt on"><span class="radio">✓</span><div class="body">
				<b>标准部署 <span class="tag-rec">推荐 · 已为你选好</span></b>
				<p>${esc(state.listen || '192.168.31.100')}:${esc(state.port)} 仅监听 LAN，数据卷写入独立分区，会话密钥自动注入。失败自动回滚到原容器。</p>
			</div></div></div>
			<div class="checks">
				<div class="chk pending"><span class="s">○</span>镜像 ${esc(state.image)} <small>待拉取</small></div>
				<div class="chk pending"><span class="s">○</span>容器 new-api <small>未启动</small></div>
			</div>`;
	}
	if (s.id === 'access') {
		return `<div class="opts">
			<div class="opt ${state.hostname ? 'on' : ''}" data-act="ac" data-v="host">
				<span class="radio">✓</span><div class="body"><b>同时启用好记的主机名</b>
				<p>${esc(hostUrl())} — 由 dnsmasq 解析到本机，局域网内输入更方便；与 IP 地址可同时使用。</p></div></div>
			<div class="opt ${!state.hostname ? 'on' : ''}" data-act="ac" data-v="ip">
				<span class="radio">✓</span><div class="body"><b>仅使用 LAN IP + 端口 <span class="tag-rec">推荐 · 已为你选好</span></b>
				<p>${esc(adminUrl())} — 无需任何额外配置，所有客户端都能直接访问。</p></div></div>
		</div>
		<div class="fieldrow">
			<div class="field"><label>访问 IP <span class="tag-rec">推荐 · 自动</span></label><input id="aIp" value="${esc(state.listen)}" placeholder="自动使用 LAN 地址"></div>
			<div class="field"><label>端口</label><input id="aPort" value="${esc(state.port)}"></div>
			<div class="field"><label>主机名</label><input id="aHost" value="${esc(state.hostname)}" placeholder="留空则只用 IP"></div>
			<div class="field"><label>LAN 访问</label><input value="部署时自动添加 LAN → Docker TCP 窄规则" readonly></div>
		</div>`;
	}
	if (s.id === 'check') {
		const r = state.checkResult;
		const item = (ok, name, detail) => `<div class="chk ${r ? (ok ? 'ok' : 'bad') : 'pending'}"><span class="s">${r ? (ok ? '✓' : '!') : '○'}</span>${name} <small>${esc(detail)}</small></div>`;
		const fwBad = !!(r && !r.firewall_ok);
		return `<div class="checks">
			${item(r && r.listen_ok, '端口 ' + esc(state.port) + ' 是否监听', r ? (r.listen_ok ? '已监听' : '未监听，检查容器是否运行') : '待检测')}
			${item(r && r.http_ok, '本机 HTTP 返回 200', r ? (r.http_ok ? '返回正常' : '无响应，检查容器健康状态') : '待检测')}
			${item(r && r.firewall_ok, 'LAN → Docker TCP 放行', r ? (r.firewall_ok ? '规则已生效' : '缺少规则，客户端将无法访问') : '部署时自动写入')}
			${item(true, 'Base URL 可生成', baseUrl())}
		</div>
		${fwBad ? `<div class="rail-note" style="border-color:var(--ember);background:var(--emberSoft);margin-top:12px">
			<b>LAN 放行规则缺失</b> — 这是唯一需要改动防火墙的一项，可就地修复，无需回到部署或重建容器。
			<div style="margin-top:10px"><button class="btn primary" type="button" data-act="fixFirewall" style="animation:none">一键修复 LAN 放行</button></div>
		</div>` : ''}
		<div class="rail-note">自检是只读探测；只有上面的「一键修复 LAN 放行」会改动配置，且只新增一条 TCP ${esc(state.port)} 窄规则，不开放 WAN。三项全部通过后，右下角「下一步」才会点亮。</div>`;
	}
	if (s.id === 'setup') {
		if (!state.setupPassword) state.setupPassword = genSetupPassword();
		if (state.setupStatus) {
			return `<div class="checks">
				<div class="chk ok"><span class="s">✓</span>管理员账号已创建 <small>网关已确认初始化完成</small></div>
				<div class="chk ok"><span class="s">✓</span>使用模式已写入 <small>重启容器后仍保留</small></div>
			</div>
			<div class="rail-note" style="margin-top:12px">初始化是一次性操作。用下面地址登录后台，添加模型渠道并创建 API Key。</div>
			<div style="margin-top:12px"><button class="btn primary" type="button" data-act="openAdmin" style="animation:none">打开管理后台 ↗</button></div>`;
		}
		if (!state.setupAvailable) {
			return `<div class="rail-note" style="border-color:var(--ember);background:var(--emberSoft);margin-bottom:12px">
				<b>无法读取网关初始化状态，初始化已阻断</b><br>${esc(state.setupReason || '镜像未返回 /api/setup 状态')}<br>
				读取不到状态时无法判断是否已初始化，继续提交只会产生未知结果。请先确认容器运行中、端口可访问，再点「重新检测初始化」。
			</div>
			<div style="margin-top:12px"><button class="btn" type="button" data-act="recheckSetup" style="animation:none">重新检测初始化</button>
			<button class="btn" type="button" data-act="logs" style="animation:none">查看容器日志</button></div>`;
		}
		if (state.setupRootInit) {
			return `<div class="rail-note" style="border-color:var(--ember);background:var(--emberSoft);margin-bottom:12px">
				<b>检测到半初始化状态，已阻断提交</b><br>数据库里已有管理员账号（root_init=true），但网关未标记初始化完成。此时接口会跳过创建账号，你填写的用户名与密码不会生效。<br>
				请用已有管理员账号登录后台处理；确认需要重建数据后再执行初始化。
			</div>
			<div style="margin-top:12px"><button class="btn primary" type="button" data-act="openAdmin" style="animation:none">用已有账号打开后台 ↗</button></div>`;
		}
		const errBox = state.setupError ? `<div class="rail-note" style="border-color:var(--ember);background:var(--emberSoft);margin-bottom:12px">
			<b>初始化失败，网关仍未完成初始化</b><br>${esc(state.setupError)}<br>
			请核对错误原因后重试；不会重复创建管理员。可查看容器日志定位后端失败原因。
			<div style="margin-top:10px"><button class="btn" type="button" data-act="logs" style="animation:none">查看容器日志</button></div>
		</div>` : '';
		return errBox + `<div class="rail-note" style="margin-bottom:12px">
			<b>初始化将写入网关数据库</b><br>数据库类型：${esc(state.setupDatabase || '读取中')} · 数据保存在独立分区的 <code>/data</code>（容器 <code>${esc(state.container || 'wrtafterai-newapi')}</code> 的挂载卷），重启与升级容器都不会丢。
		</div>` + `<div class="fieldrow">
				<div class="field"><label>管理员用户名 <span class="tag-rec">默认 admin · 可修改</span></label><input id="suUser" value="admin" maxlength="12" autocomplete="off" placeholder="1–12 位字母/数字/下划线/连字符"></div>
				<div class="field"><label>使用模式</label><select id="suMode">
					<option value="1">自用模式（推荐 · 不显示注册与支付）</option>
					<option value="0">标准模式（保留多用户与支付功能）</option>
				</select></div>
				<div class="field"><label>管理员密码 <span class="tag-rec">已生成 · 可修改</span></label>
					<div class="pwrow"><input id="suPass" value="${esc(state.setupPassword)}" autocomplete="new-password"><button class="btn tiny" type="button" data-act="regenPass" style="animation:none">换一个</button><button class="btn tiny" type="button" data-copy="${esc(state.setupPassword)}" style="animation:none">复制</button></div>
					<small class="field-hint" id="suPassHint">8–64 位字母、数字或 @#%^&*+=_.- 符号</small></div>
				<div class="field"><label>确认密码</label><input id="suConfirm" value="${esc(state.setupPassword)}" autocomplete="new-password"><small class="field-hint" id="suConfirmHint"></small></div>
			</div>
			<div class="rail-note" style="border-color:var(--ember);background:var(--emberSoft);margin-top:12px">
				<b>密码只发送这一次</b>：路由器不保存它、日志里也看不到。请确认用户名与密码后复制保存好，再点「初始化网关」。<b>提交后会回读网关状态确认</b>，未确认不会标记为完成，也不要重复提交。
			</div>`;
	}
	if (s.id === 'deliver') {
		return `<div class="copyrow"><code>${esc(baseUrl())}</code>
				<button class="btn cyan" data-copy="${esc(baseUrl())}">复制 Base URL</button></div>
			<div class="copyrow"><code>${esc(adminUrl())}</code>
				<button class="btn" data-copy="${esc(adminUrl())}">复制后台</button></div>
			${state.hostname ? `<div class="copyrow"><code>${esc(hostUrl())}</code>
				<button class="btn" data-copy="${esc(hostUrl())}">复制主机名地址</button></div>` : ''}
			<div class="checks" style="margin-top:16px">
				<div class="chk ok"><span class="s">✓</span>Docker / 独立分区 / 容器 / 接入自检 / 网关初始化 全部通过 <small>健康</small></div>
			</div>`;
	}
	return '';
}

function actionZone(s, i) {
	if (!s.action) return '';
	if (state.deploying) return '<div class="rail-note" style="margin-top:16px">事务进行中，进度自动刷新；请不要关闭电源。</div>';
	// 重新配置态：允许重做 config 之后的可重复步骤（部署 / 自检），否则「已完成」门禁会把修复路径堵死。
	const redoable = state.reconfiguring && (s.id === 'deploy' || s.id === 'check' || s.id === 'setup');
	const setupPending = s.id === 'setup' && !state.setupStatus;
	if (i < state.progress && !redoable && !setupPending) return '<div class="chk ok" style="margin-top:16px"><span class="s">✓</span>本步已完成 <small>右下角「下一步」已点亮</small></div>';
	const blocked = (state.stage === 'no_docker' && i === 0) || (state.stage === 'failed' && i === 3);
	if (blocked) {
		const label = state.stage === 'failed' ? '重试部署' : s.action;
		return '<div style="margin-top:16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap">' +
			'<button class="btn primary" style="animation:none" data-act="action">' + label + '</button>' +
			'<span style="font-size:11.5px;color:var(--text3)">' + (state.stage === 'failed' ? '已回滚，重试不影响其它服务' : '需完整版固件') + '</span></div>';
	}
	return '<div style="margin-top:16px;display:flex;align-items:center;gap:12px;flex-wrap:wrap">' +
		'<button class="btn primary" style="animation:none" data-act="action">' + s.action + '</button>' +
		'<span style="font-size:11.5px;color:var(--text3)">执行后「下一步」会自动点亮</span></div>';
}

function stepcardHTML() {
	const i = Math.min(state.step, STEPS.length - 1), s = STEPS[i];
	return `<div class="card stepcard"><div class="inner">
		<div class="step-top"><span class="badge">当前步骤 ${i + 1} / 8</span>
			<span class="badge soft">阶段${s.phase === 1 ? '一 · 部署网关' : '二 · 交付接入'}</span>
			<span style="font-size:11px;color:var(--text3);margin-left:auto">${state.deploying && s.id === 'deploy' ? esc(jobUI(state.jobStage).t) : s.sub}</span></div>
		<h2>${s.title}</h2>
		<p class="lead">${s.lead}</p>
		${stepBody(s, i)}
		${actionZone(s, i)}
	</div></div>`;
}

/* ---- 右栏：随当前步骤变化的上下文帮助 ---- */
function railHTML() {
	const h = state.mode === 'console' ? {
		what: '管理中心是网关就绪后的常态界面：看健康状态、拿接入地址、做日常运维。配置向导只在初次部署或重新配置时才会出现。',
		why: '把「一次性引导」与「长期使用」分成两种模式，共用同一套色板与组件，既不会互相干扰，也保证视觉与操作一致。',
		tips: ['健康灯全部青蓝表示正常', '页面底部「重新配置」可回到向导', '日志按钮只显示网关容器日志'],
		links: ['网关管理后台', '容器日志（页面按钮）', '网络 → DHCP/DNS']
	} : STEPS[Math.min(state.step, STEPS.length - 1)].help;
	const title = state.mode === 'console' ? '使用帮助' : '本步指引';
	const sub = state.mode === 'console' ? '管理中心' : STEPS[Math.min(state.step, STEPS.length - 1)].name;
	return `<div class="card">
		<div class="rail-head"><span class="ic">i</span><b>${title}</b><span>${sub}</span></div>
		<div class="rail-body">
			<div class="rail-sec"><h4>这一步在做什么</h4><p>${h.what}</p></div>
			<div class="rail-sec"><h4>为什么需要</h4><p>${h.why}</p></div>
			<div class="rail-sec"><h4>注意事项</h4><ul>${h.tips.map(t => `<li>${t}</li>`).join('')}</ul></div>
			<div class="rail-sec"><h4>相关位置</h4>${h.links.map(l => `<a class="rail-link" href="#">${l} →</a>`).join('')}</div>
			<div class="rail-note">本栏内容随当前步骤自动变化，只讲此刻用得到的，不重复堆叠全部手册。</div>
		</div></div>`;
}

/* ---- 管理中心：只看运行事实与常用操作，不重复向导内容 ---- */
/* 健康卡：读真实字段，状态以青蓝=正常 / 橙=异常，杜绝写死「全部通过」。
   异常项可带就地修复动作——状态可见即操作可达。 */
function healthCard(k, ok, v, sub, fixLabel, fixAct) {
	return `<div class="hcard"><div class="k">${esc(k)}</div>
		<div class="v ${ok ? '' : 'bad'}"><span class="led"></span>${esc(v)}</div>
		<div class="sub">${esc(sub)}</div>
		${(!ok && fixLabel) ? `<button class="btn hcard-fix" type="button" data-act="${esc(fixAct || 'fixFirewall')}" style="animation:none">${esc(fixLabel)}</button>` : ''}</div>`;
}
function consoleHTML() {
	const running = state.containerState === 'running';
	const label = running ? '运行中' : ({ absent: '未部署', exited: '已停止', created: '未启动', dead: '异常', restarting: '重启中', paused: '已暂停' }[state.containerState] || state.containerState || '未知');
	const primaryAction = running ? 'restart' : 'start';
	const primaryLabel = running ? '重启网关' : '启动网关';
	const dockerOk = !!state.dockerRunning;
	const partitionOk = !state.dataOnOverlay;
	const fwOk = !!state.firewallRule;
	const setupOk = !!state.setupStatus;
	return `
		<div class="section-title"><h3>运行健康</h3><i></i><small>实时状态 · 点「刷新状态」更新</small></div>
		<div class="health">
			${healthCard('Docker 守护进程', dockerOk, dockerOk ? '运行中' : '未运行', state.dockerInstalled ? '完整版固件内置' : '未检测到内置')}
			${healthCard('数据分区', partitionOk, partitionOk ? '独立分区' : '系统分区', partitionOk ? (state.dataMount || '/mnt/data') : '镜像与数据会撑满系统盘')}
			${healthCard('网关容器', running, label, (state.container || 'wrtafterai-newapi') + (state.containerStatus ? ' · ' + state.containerStatus : ''))}
			${healthCard('局域网放行', fwOk, fwOk ? '已放行' : '未放行', fwOk ? 'LAN → Docker TCP ' + esc(state.port || '3000') : '缺少窄放行规则，客户端可能无法访问', '一键修复')}
			${healthCard('管理员账号', setupOk, setupOk ? '已初始化' : '未初始化', setupOk ? '网关管理员已创建' : (state.setupAvailable ? '打开初始化步骤创建管理员' : '无法读取镜像初始化状态'), '去初始化', 'goSetup')}
		</div>

		<div class="section-title"><h3>统一接入地址</h3><i></i><small>给客户端使用</small></div>
		<div class="deliver">
			<h3>OPENAI 兼容 · BASE URL</h3>
			<div class="big mono">${esc(baseUrl())}</div>
			<div class="cap">把客户端的 OpenAI 兼容地址改为它，请求经过网关才会产生真实的 Token 用量与成本数据。</div>
			<div class="deliver-acts">
				<button class="btn cyan" data-copy="${esc(baseUrl())}">复制 Base URL</button>
				<button class="btn" data-copy="${esc(adminUrl())}">复制管理后台</button>
				${state.hostname ? `<button class="btn" data-copy="${esc(hostUrl())}">复制主机名地址</button>` : ''}
				<button class="btn primary" data-act="openAdmin" style="animation:none">打开管理后台 ↗</button>
			</div>
		</div>

		<div class="section-title"><h3>常用运维</h3><i></i><small>按需执行，非线性</small></div>
		<div class="ops">
			<div class="op" data-act="containerAction" data-v="${primaryAction}"><span class="ar">→</span><b>${primaryLabel}</b><p>${running ? '事务式重启，失败自动回滚' : '启动已部署的网关容器'}</p></div>
			${running ? `<div class="op" data-act="containerAction" data-v="stop"><span class="ar">→</span><b>停止网关</b><p>保留独立分区上的全部数据</p></div>` : ''}
			<div class="op" data-act="logs"><span class="ar">→</span><b>Docker 日志</b><p>查看网关容器的实时运行日志</p></div>
			<div class="op" data-act="recheck"><span class="ar">→</span><b>重新自检</b><p>复检端口监听、HTTP 200 与 LAN 放行</p></div>
			<div class="op" data-act="refresh"><span class="ar">→</span><b>刷新状态</b><p>重新读取容器与网络状态</p></div>
		</div>

		<div class="strip">
			<div><div class="k">容器</div><div class="v mono">${esc(state.container || '—')}</div></div>
			<div><div class="k">容器 IP</div><div class="v mono">${esc(state.containerIp || '—')}</div></div>
			<div><div class="k">镜像</div><div class="v mono">${esc(state.containerImage || state.image || '—')}</div></div>
			<div><div class="k">端口映射</div><div class="v mono">${esc(state.containerPorts || ((state.listen || 'LAN') + ':' + state.port + ' → 3000/tcp'))}</div></div>
			<div><div class="k">重启策略</div><div class="v">${esc(state.containerRestart || '—')}</div></div>
			<div><div class="k">数据目录</div><div class="v mono">${esc(state.dataRoot || '—')}</div></div>
			<div><div class="k">挂载点</div><div class="v mono">${esc(state.dataMount || '/mnt/data')}</div></div>
			<div><div class="k">会话密钥</div><div class="v">已设置 · 0600</div></div>
		</div>

		<details class="guide"><summary>客户端接入说明</summary><ol>
			<li>复制上面的 Base URL，在客户端里选择 OpenAI 兼容接口。</li>
			<li>打开网关管理后台，用初始化时设置的管理员账号登录。</li>
			<li>填入模型服务商 API Key，为应用生成受控子令牌与配额。</li>
		</ol></details>
		<div class="console-foot"><span>需要改端口、主机名或重新部署？</span><button class="btn ghost reconfig" data-act="rewizard">重新配置</button></div>`;
}

/* ---- 设计说明（保留，可折叠） ---- */
function notesHTML() {
	return `	<p><b>一个页面，两种模式。</b>不做多菜单 / 多 URL 分页：后端 <code>status</code> 已给出单一 verdict，分 URL 会造成状态重复拉取与不一致。
	<code>stage === 'ready'</code> 且初始化状态已确认时才默认进入「管理中心」；容器起来了但管理员没建好，会停在第三阶段「初始化网关」。</p>
	<p><b>一致性契约：</b>橙＝当前/主行动，青蓝＝完成/正常（绿色已剔除）；最佳选项默认预选并标「推荐」；主 CTA 满足条件才高亮。</p>
	<p><b>落地映射：</b>Journey 总纲 · Active Step 活动卡 · Help Rail 右栏 · Action Bar 固定操作栏；后端 status 无需改动，仅前端消费现有字段。</p>`;
}

/* ---- 渲染总入口（写入 Shadow DOM） ---- */
function render() {
	if (!shadow) return;
	const root = shadow.getElementById('wa-root');
	root.dataset.theme = state.theme;
	root.dataset.mode = state.mode;
	// 管理中心是常态界面：隐藏顶部模式切换，避免「配置向导」按钮持续高亮干扰。
	const modeSeg = shadow.getElementById('modeSeg');
	if (modeSeg) modeSeg.style.display = state.mode === 'console' ? 'none' : '';

	const segs = shadow.querySelectorAll('[data-mode]');
	segs.forEach(b => {
		b.classList.toggle('on', b.dataset.mode === state.mode);
		b.classList.toggle('wiz', b.dataset.mode === 'wizard');
	});
	shadow.getElementById('pageTitle').textContent = state.mode === 'console' ? 'AI 网关 · 管理中心' : '把 AI 网关跑起来';
	shadow.getElementById('pageSub').textContent = state.mode === 'console'
		? '查看容器、网络与日志，执行常用操作。'
		: '按引导完成部署，拿到可给客户端使用的统一接入地址。';
		shadow.getElementById('modePill').textContent = state.mode === 'console'
			? '管理中心 · 实时状态' : `引导模式 · 步骤 ${Math.min(state.step + 1, 8)} / 8`;

	shadow.getElementById('main').innerHTML = journeyHTML() + (state.mode === 'console' ? consoleHTML() : stepcardHTML());
	shadow.getElementById('rail').innerHTML = state.mode === 'console' ? '' : railHTML();
	shadow.getElementById('noteBody').innerHTML = notesHTML();

	let g;
	if (state.mode === 'console') {
		const issues = [];
		if (!state.dockerRunning) issues.push('Docker 未运行');
		if (state.dataOnOverlay) issues.push('数据仍在系统分区');
		if (state.containerState !== 'running') issues.push('容器未运行');
		if (!state.firewallRule) issues.push('LAN 未放行');
		if (state.setupAvailable && !state.setupStatus) issues.push('管理员未初始化');
		g = issues.length
			? { ok: false, msg: '待处理：' + issues.join('、') }
			: { ok: true, msg: '网关运行中 · 健康检查全部通过' };
	} else {
		g = gateOf(state.step);
	}
	const gate = shadow.getElementById('gate');
	gate.className = 'gate ' + (g.ok ? 'ok' : 'warn');
	gate.innerHTML = `<span class="gd"></span>${g.msg}`;
	const cta = shadow.getElementById('ctaBtn');
	cta.textContent = state.step >= 7 ? '进入管理中心 →' : '下一步：' + STEPS[state.step + 1].name + ' →';
	cta.className = 'btn ' + (g.ok ? 'primary' : 'disabled');
	cta.disabled = !g.ok;
	const actionbar = shadow.querySelector('.actionbar');
	if (actionbar) actionbar.style.display = state.mode === 'console' ? 'none' : '';
	shadow.getElementById('backBtn').style.display = (state.step === 0) ? 'none' : '';
	const secondBtn = shadow.getElementById('secondBtn');
	secondBtn.style.display = '';
	const secondLabels = { env: '重新检测 Docker', storage: '重新检测分区', config: '校验参数', deploy: '刷新部署状态', access: '重新检测', check: '重新自检', setup: '重新检测初始化', deliver: '刷新状态' };
	secondBtn.textContent = secondLabels[STEPS[Math.min(state.step, STEPS.length - 1)].id] || '重新检测';

	const ms = shadow.getElementById('manualDev');
	if (ms) { ms.value = state.manualDev; }
	bindInputs();
}

function bindInputs() {
	const map = { fPort: 'port', fImage: 'image', fListen: 'listen', fHost: 'hostname' };
	for (const id in map) {
		const el = shadow.getElementById(id); if (!el) continue;
		el.addEventListener('input', () => {
			state[map[id]] = el.value;
			if (state.step === 2) {
				const g = gateOf(2), cta = shadow.getElementById('ctaBtn');
				cta.className = 'btn ' + (g.ok ? 'primary' : 'disabled'); cta.disabled = !g.ok;
				const gate = shadow.getElementById('gate');
				gate.className = 'gate ' + (g.ok ? 'ok' : 'warn'); gate.innerHTML = '<span class="gd"></span>' + g.msg;
			}
		});
	}
	const ms = shadow.getElementById('manualDev');
	if (ms) ms.addEventListener('change', () => {
		state.manualDev = ms.value;
		state.storageChoice = 'manual';
		render();
	});
	const mfs = shadow.getElementById('manualFs');
	if (mfs) mfs.addEventListener('change', () => {
		state.manualFstype = mfs.value === 'ext4' ? 'ext4' : 'f2fs';
		state.storageChoice = 'manual';
		render();
	});
	const mm = shadow.getElementById('manualMount');
	if (mm) mm.addEventListener('input', () => {
		state.manualMount = mm.value;
		state.storageChoice = 'manual';
	});
	const aIp = shadow.getElementById('aIp'), aPort = shadow.getElementById('aPort'), aHost = shadow.getElementById('aHost');
	if (aIp) aIp.addEventListener('input', () => { state.listen = aIp.value; });
	if (aPort) aPort.addEventListener('input', () => { state.port = aPort.value; });
	if (aHost) aHost.addEventListener('input', () => { state.hostname = aHost.value; });
}

/* ---- 真实后端操作 ---- */
function confirmDialog(title, lines, onConfirm) {
	ui.showModal(title, [
		E('p', {}, '以下内容将在本机执行，请先确认：'),
		E('ul', { 'style': 'line-height:1.8' }, (lines || []).map(l => E('li', {}, l))),
		E('p', {}, '请确认影响范围后再执行；容器数据卷会保留。'),
		E('div', { 'class': 'right' }, [
			E('button', { 'class': 'btn', 'type': 'button', 'click': () => ui.hideModal() }, '取消'),
			' ',
			E('button', { 'class': 'btn btn-primary', 'type': 'button', 'click': () => { ui.hideModal(); onConfirm(); } }, '确认执行')
		])
	]);
}
function previewAndRun(kind, args, runFn) {
	callPreview(kind, args.dev || '', args.fstype || '', args.mount || '', args.action || '').then(res => {
		if (!res || !res.success) { toast((res && res.error) || '预览失败'); return; }
		const token = res.confirm_token;
		// 必须在前端拦住空 token：否则后端 valid_token 会报误导性的「缺少有效的二次确认」
		if (typeof token != 'string' || !/^[0-9a-f]{24}$/.test(token)) {
			toast('预览未返回有效的确认令牌，请重试'); return;
		}
		let confirmed = false;
		confirmDialog('确认操作', res.lines, () => {
			if (confirmed) return;  // 防重复点击：token 是一次性的，二次消费会失败
			confirmed = true;
			runFn(token);
		});
	}).catch(e => toast(String(e)));
}
function saveParams() {
	return callSave(state.port, state.image, state.listen, state.hostname);
}
function doAction() {
	const i = Math.min(state.step, STEPS.length - 1), id = STEPS[i].id;
	if (id === 'env') {
		if (!state.dockerInstalled) { toast('当前镜像未内置 Docker'); return; }
		callDockerUp().then(res => {
			if (!res || !res.success) { toast((res && res.error) || '启动失败'); return; }
			toast('Docker 已启动，环境检查通过'); state.progress = Math.max(state.progress, 1); refreshLite();
		}).catch(e => toast(String(e)));
	} else if (id === 'storage') {
		if (storageUseManual()) {
			const dev = state.manualDev;
			const fstype = state.manualFstype === 'ext4' ? 'ext4' : 'f2fs';
			const mount = String(state.manualMount || '').trim();
			if (!dev) { toast('请先选择一块可用分区'); return; }
			if (!/^\/mnt\/[A-Za-z0-9_-]{1,32}$/.test(mount)) {
				toast('挂载点必须以 /mnt/ 开头，且只能包含字母、数字、连字符和下划线'); return;
			}
			previewAndRun('storage', { dev, fstype, mount }, token => {
				callStorage(token, dev, fstype, mount).then(res => {
					if (!res || !res.success) { toast((res && res.error) || '配置失败'); return; }
					toast('已开始配置分区'); state.progress = Math.max(state.progress, 2); setTimeout(refresh, 1500);
				}).catch(e => toast(String(e)));
			});
		} else {
			previewAndRun('auto_storage', {}, token => {
				callAutoStorage(token).then(res => {
					if (!res || !res.success) { toast((res && res.error) || '自动创建失败'); return; }
					toast('数据分区已就绪'); state.progress = Math.max(state.progress, 2); setTimeout(refresh, 1500);
				}).catch(e => toast(String(e)));
			});
		}
	} else if (id === 'deploy') {
		if (state.stage === 'failed') {
			previewAndRun('deploy', {}, token => {
				callDeploy(token).then(r => {
					if (!r || !r.success) { toast((r && r.error) || '重试失败'); return; }
					toast('已重新开始部署'); state.deploying = true; setTimeout(refresh, 1200);
				}).catch(e => toast(String(e)));
			});
			return;
		}
		saveParams().then(res => {
			if (!res || !res.success) { toast((res && res.error) || '设置无效'); return Promise.reject('invalid'); }
			return previewAndRun('deploy', {}, token => {
				callDeploy(token).then(r => {
					if (!r || !r.success) { toast((r && r.error) || '部署失败'); return; }
					toast('已开始部署，进度自动刷新'); state.deploying = true; setTimeout(refresh, 1200);
				}).catch(e => toast(String(e)));
			});
		}).catch(e => { if (e !== 'invalid') toast(String(e)); });
	} else if (id === 'setup') {
		if (state.setupStatus) { toast('网关已初始化，可直接进入下一步'); return; }
		const eu = shadow.getElementById('suUser'), ep = shadow.getElementById('suPass'), ec = shadow.getElementById('suConfirm'), em = shadow.getElementById('suMode');
		const u = (eu ? eu.value : '').trim();
		const p = ep ? ep.value : '';
		const confirm = ec ? ec.value : '';
		const mode = (em && em.value === '0' ? 0 : 1); // 传给 ubus 时必须转成字符串，见下方 String(mode)
		if (!/^[A-Za-z0-9_-]{1,12}$/.test(u)) { toast('用户名须为 1–12 位字母、数字、下划线或连字符'); return; }
		if (p !== confirm) { toast('两次输入的密码不一致'); return; }
		if (!/^[A-Za-z0-9@#%^&*+=_.-]{8,64}$/.test(p)) { toast('密码须为 8–64 位字母、数字或 @#%^&*+=_.- 符号'); return; }
		state.setupPassword = p; state.setupError = '';
		previewAndRun('setup_init', {}, token => {
			const op = showOp('正在初始化 New API', '正在创建管理员账号并写入使用模式，通常需要几秒');
			longRpc(() => callSetupInit(token, u, p, String(mode))).then(res => {
				op.close();
				if (!res || !res.success) {
					state.setupError = rpcErrText(res && res.error ? res.error : res);
					toast('初始化失败：' + state.setupError); render(); refresh(); return;
				}
				// 后端已回读网关确认成功；前端再用最新状态刷新一次，避免显示陈旧缓存
				refresh().then(() => {
					state.setupStatus = true; state.progress = 8; state.setupError = '';
					toast('网关已初始化，请用刚设置的账号登录后台');
					go(7);
				});
			}).catch(e => {
				if (!isTimeout(e)) {
					op.close(); state.setupError = rpcErrText(e);
					toast('初始化失败：' + state.setupError); render(); return;
				}
				op.note('前端等待已超时，后端可能仍在执行，正在核对初始化状态…');
				waitBackend(r => r.setup_status === true || r.setup_status === '1', '网关已初始化', '初始化超时，请打开管理后台确认');
			});
		});
	} else if (id === 'check') {
		callAccessCheck().then(res => {
			state.checkResult = res || null; render();
			if (!res || !res.success) { toast((res && res.error) || '自检未通过'); return; }
			if (!(res.listen_ok && res.http_ok && res.firewall_ok)) { toast('自检未通过：下方标红项可就地修复，三项通过后才能继续'); return; }
			callAccessDone().then(r => {
				if (!r || !r.success) { toast((r && r.error) || '保存失败'); return; }
				toast('自检通过，接下来初始化网关'); state.progress = Math.max(state.progress, 6); setTimeout(refresh, 800);
			}).catch(e => toast(String(e)));
		}).catch(e => toast(String(e)));
	}
}
function nextStep() {
	if (state.mode === 'console') { setMode('wizard', 0); return; }
	const i = Math.min(state.step, STEPS.length - 1), id = STEPS[i].id;
	if (id === 'config') {
		saveParams().then(res => {
			if (!res || !res.success) { toast((res && res.error) || '保存失败'); return; }
			toast('设置已保存'); state.progress = Math.max(state.progress, 3); go(state.progress);
		}).catch(e => toast(String(e)));
		return;
	}
	if (id === 'access') {
		saveParams().then(res => {
			if (!res || !res.success) { toast((res && res.error) || '保存失败'); return; }
			toast('地址已保存，如改了端口需重新部署'); state.progress = Math.max(state.progress, 5); go(state.progress);
		}).catch(e => toast(String(e)));
		return;
	}
	if (state.step >= 7) { setMode('console'); return; }
	go(Math.min(state.progress, 7));
}
function startDeployOnly() { state.deploying = true; state.deployPct = 6; render(); }

function go(i) { state.step = Math.max(0, Math.min(7, i)); render(); if (E0) E0.scrollIntoView && E0.scrollIntoView({ block: 'start' }); }
function setMode(m, step) {
	state.mode = m; state.userToggled = true;
	if (step != null) state.step = step;
	// 回到管理中心即退出重新配置态，下次进入是全新的一次
	if (m === 'console') { state.reconfiguring = false; state.checkResult = null; }
	render();
}

function recheckSetup() {
	callSetupStatus().then(res => {
		if (!res || !res.success) { toast('初始化状态读取失败：' + ((res && res.error) || '未知错误')); return; }
		state.setupStatus = !!res.setup_status;
		state.setupAvailable = !!res.setup_available;
		state.setupRootInit = !!res.root_init;
		state.setupReason = res.setup_reason || '';
		state.setupDatabase = res.database || '';
		render();
		toast(state.setupStatus ? '网关已初始化' :
			(state.setupAvailable ? (state.setupRootInit ? '半初始化状态：需先处理已有管理员' : '管理员尚未创建，可初始化') :
			'无法读取状态，初始化已阻断：' + (state.setupReason || '未知原因')));
	}).catch(e => toast(String(e)));
}
function showContainerLogs() {
	callContainerLogs('160').then(res => {
		if (!res || !res.success) { toast((res && res.error) || '日志读取失败'); return; }
		const text = (res.logs || []).join('\n') || '（暂无日志）';
		const pre = E('pre', { 'class': 'docker-log-view' }, text);
		const copyBtn = E('button', { 'class': 'btn', 'type': 'button', 'click': () => copy(text) }, '复制日志');
		const refreshBtn = E('button', { 'class': 'btn', 'type': 'button', 'click': () => { ui.hideModal(); showContainerLogs(); } }, '刷新');
		const closeBtn = E('button', { 'class': 'btn btn-primary', 'type': 'button', 'click': () => ui.hideModal() }, '关闭');
		ui.showModal('Docker 容器日志 · ' + (state.container || ''), [
			E('p', { 'class': 'log-caption' }, '这里只显示网关容器的 stdout/stderr，不是路由器系统日志。'),
			pre,
			E('div', { 'class': 'right log-actions' }, [copyBtn, ' ', refreshBtn, ' ', closeBtn])
		]);
	}).catch(e => toast(String(e)));
}
function runContainerAction(action) {
	previewAndRun('container_action', { action: action }, token => {
		const names = { start: '正在启动网关容器', stop: '正在停止网关容器', restart: '正在重启网关容器' };
		const op = showOp(names[action] || '正在操作容器', 'Docker 正在切换容器状态，通常需要数秒到十几秒');
		longRpc(() => callContainerAction(token, action)).then(res => {
			op.close();
			if (!res || !res.success) { toast((res && res.error) || '操作失败'); return; }
			toast(action === 'start' ? '网关已启动' : (action === 'stop' ? '网关已停止' : '网关已重启'));
			setTimeout(refresh, 800);
		}).catch(e => {
			if (!isTimeout(e)) { op.close(); toast(String(e)); return; }
			op.note('请求已超过前端等待时间，后端可能仍在执行，正在核对真实状态…');
			const want = action === 'stop' ? 'exited' : 'running';
			waitBackend(r => r.container_state === want, '容器状态已更新', '操作超时，请在系统日志中查看 Docker 状态');
		});
	});
}
/* 就地修复 LAN → Docker 放行：只新增一条窄规则，不走重新部署、不碰容器与数据 */
function fixFirewall() {
	previewAndRun('fix_firewall', {}, token => {
		const op = showOp('正在修复局域网放行', '正在写入 LAN → Docker 窄规则并重载防火墙，通常需要 10–30 秒');
		const done = () => {
			op.close();
			state.firewallRule = true;
			if (state.checkResult) state.checkResult.firewall_ok = true;
			toast('LAN → Docker 放行规则已修复');
			setTimeout(refresh, 500);
		};
		longRpc(() => callFixFirewall(token)).then(res => {
			if (!res || !res.success) { op.close(); toast((res && res.error) || '修复失败'); return; }
			done();
		}).catch(e => {
			if (!isTimeout(e)) { op.close(); toast(String(e)); return; }
			op.note('前端等待已超时，但规则写入可能仍在进行，正在核对防火墙状态…');
			waitBackend(r => r.firewall_rule === true || r.firewall_rule === '1', 'LAN → Docker 放行规则已修复', '修复超时，请在系统日志中查看防火墙重载结果');
		});
	});
}

/* ---- 数据加载与 stage 校准 ---- */
function applyStatus(res) {
	if (!res || !res.success) return;
	state.stage = res.stage || state.stage;
	state.error = res.error || res.job_error || '';
	state.dockerInstalled = !!res.docker_installed;
	state.dockerRunning = !!res.docker_running;
	state.dataRoot = res.docker_data_root || '';
	state.dataMount = res.data_mountpoint || res.data_mount || '';
	state.dataOnOverlay = !!res.data_on_overlay;
	state.port = res.port || state.port;
	state.image = res.image || state.image;
	state.listen = res.listen_ip || '';
	state.hostname = res.hostname || '';
	state.container = res.container || state.container;
	state.containerState = res.container_state || state.containerState;
	state.containerIp = res.container_ip || '';
	state.containerPorts = res.container_ports || '';
	state.containerImage = res.container_image || '';
	state.containerStatus = res.container_status || '';
	state.containerRestart = res.container_restart || '';
	state.firewallRule = !!res.firewall_rule;
	state.setupStatus = (res.setup_status === true || res.setup_status === 1 || res.setup_status === '1');
	state.baseUrl = res.base_url || '';
	state.adminUrl = res.admin_url || '';
	state.hostUrl = res.hostname_url || res.host_url || '';

	const p = progressForStage(state.stage);
	if (p != null) state.progress = Math.max(state.progress, p);
	state.deploying = (state.stage === 'busy');
	state.jobStage = res.job_stage || '';
	state.jobStart = Number(res.job_start || 0) || 0;
	state.jobHint = res.job_hint || '';
	state.jobTs = Number(res.job_ts || 0) || 0;
	if (state.deploying) state.deployPct = deployPctForJob(res.job_stage);
	// 容器 ready 不等于网关可用：管理员账号未建好时停在「初始化网关」步，
	// 不能把用户直接丢进一个还不能登录的管理中心。
	// 6/8 = 前六步完成、停在第七步「初始化网关」；只有网关确认 status=true 才进 8/8
	if (state.stage === 'ready') state.progress = state.setupStatus ? 8 : 6;

	state.step = Math.max(0, Math.min(7, state.progress));
	if (state.stage === 'ready' && !state.setupStatus) state.step = 6;
	if (state.stage === 'ready' && state.setupStatus && !state.userToggled) state.mode = 'console';
	else if (state.stage === 'ready' && !state.setupStatus && !state.userToggled) state.mode = 'wizard';
}
function refreshLite() {
	return L.resolveDefault(callStatus(), {}).then(res => { applyStatus(res); render(); });
}
function refresh() {
	return Promise.all([
		L.resolveDefault(callStatus(), {}),
		L.resolveDefault(callCandidates(), { candidates: [] }),
		L.resolveDefault(callDiagnostics(), {}),
		L.resolveDefault(callSetupStatus(), {})
	]).then(data => {
		state.candidates = (data[1] && data[1].candidates) || [];
		state.freeTail = (data[1] && data[1].free_tail) || null;
		state.diag = data[2] || {};
		// 已选分区若不在新候选里（被挂载/移除），回退到最安全的候选
		const stillValid = state.manualDev && state.candidates.some(c => c.dev === state.manualDev);
		if (!stillValid) state.manualDev = pickSafestCandidate(state.candidates);
		applyStatus(data[0]);
		const su = data[3] || {};
		if (su.success) {
			state.setupStatus = !!su.setup_status;
			state.setupAvailable = !!su.setup_available;
			state.setupDatabase = su.database || '';
			state.setupReason = su.setup_reason || '';
			state.setupRootInit = !!su.root_init;
			// 状态缓存可能晚于容器就绪到达；已初始化时自动落到管理中心
			if (state.setupStatus && state.stage === 'ready' && !state.userToggled) {
				state.progress = 8; state.step = 7; state.mode = 'console';
			}
		}
		render();
		if (state.stage === 'busy') {
			if (!timer) timer = setInterval(refresh, 2500);
			if (!ticker) ticker = setInterval(tick, 1000);
		} else {
			if (timer) { clearInterval(timer); timer = null; }
			if (ticker) { clearInterval(ticker); ticker = null; }
		}
	}).catch(e => toast(String(e)));
}

/* ---- 事件委托（绑定在 Shadow root） ---- */
function bindEvents() {
	shadow.addEventListener('click', e => {
		const t = e.target.closest('[data-act], [data-copy]');
		if (!t) return;
		if (t.dataset.copy) { copy(t.dataset.copy); return; }
		const a = t.dataset.act;
		if (a === 'step') { go(+t.dataset.i); }
		else if (a === 'action') { doAction(); }
		else if (a === 'st') { state.storageChoice = t.dataset.v; render(); }
		else if (a === 'ac') {
			const host = t.dataset.v === 'host';
			state.hostname = host ? (state.hostname || 'ai') : '';
			render();
		}
		else if (a === 'env') { toast(state.dockerInstalled ? '已选好推荐方案，点「启动 Docker」执行' : '需完整版固件'); }
		else if (a === 'rewizard') {
			// 重新配置直达「端口与密钥」步，Docker/分区用真实状态判断、不重复引导；
			// config→deploy→check 三步可重做，避免「已完成」门禁堵死修复路径。
			state.reconfiguring = true; state.checkResult = null; setMode('wizard', 2);
		}
		else if (a === 'refresh') { refresh().then(() => toast('状态已刷新')); }
		else if (a === 'recheck') {
			callAccessCheck().then(res => {
				state.checkResult = res || null; render();
				toast(res && res.listen_ok && res.http_ok && res.firewall_ok ? '自检通过：端口 / HTTP / LAN 放行' : '自检未通过：请检查容器、端口与 LAN 放行规则');
			}).catch(e => toast(String(e)));
		}
		else if (a === 'reconfig') { setMode('wizard', 4); }
		else if (a === 'openAdmin') { window.open(adminUrl(), '_blank'); }
		else if (a === 'regenPass') {
			state.setupPassword = genSetupPassword();
			const np = shadow.getElementById('suPass'), nc = shadow.getElementById('suConfirm');
			if (np) np.value = state.setupPassword;
			if (nc) nc.value = state.setupPassword;
			const cp = t.parentElement ? t.parentElement.querySelector('[data-copy]') : null;
			if (cp) cp.dataset.copy = state.setupPassword;
			toast('已生成新密码，请复制保存');
		}
		else if (a === 'copydiag') { copy(diagnosticsText()); }
		else if (a === 'logs') { showContainerLogs(); }
		else if (a === 'recheckSetup') { recheckSetup(); }
			else if (a === 'fixFirewall') { fixFirewall(); }
			else if (a === 'goSetup') { state.reconfiguring = true; state.userToggled = true; setMode('wizard', 6); }
			else if (a === 'containerAction') { runContainerAction(t.dataset.v || 'start'); }
	});
	['suUser','suPass','suConfirm'].forEach(id => {
		const el = shadow.getElementById(id);
		if (!el) return;
		el.addEventListener('input', () => {
			const u = shadow.getElementById('suUser'), pw = shadow.getElementById('suPass'), c = shadow.getElementById('suConfirm');
			const ph = shadow.getElementById('suPassHint'), ch = shadow.getElementById('suConfirmHint');
			if (ph && pw) {
				const ok = /^[A-Za-z0-9@#%^&*+=_.-]{8,64}$/.test(pw.value);
				ph.textContent = ok ? '密码格式有效' : '8–64 位字母、数字或 @#%^&*+=_.- 符号';
				ph.style.color = ok ? 'var(--cyan)' : '';
			}
			if (ch && pw && c) {
				const ok = pw.value === c.value;
				ch.textContent = ok ? '两次密码一致' : '两次输入的密码不一致';
				ch.style.color = ok ? 'var(--cyan)' : 'var(--ember)';
			}
			if (u) u.style.borderColor = /^[A-Za-z0-9_-]{1,12}$/.test(u.value) ? '' : 'var(--ember)';
		});
	});
	shadow.querySelectorAll('[data-mode]').forEach(b => {
		b.addEventListener('click', () => {
			if (b.dataset.mode === 'wizard' && state.mode === 'console') {
				// 从管理中心切回向导等同重新配置：直达参数步，不重复引导环境/分区
				state.reconfiguring = true; state.checkResult = null; setMode('wizard', 2);
			} else {
				setMode(b.dataset.mode);
			}
		});
	});
	shadow.getElementById('themeBtn').addEventListener('click', () => {
		state.theme = state.theme === 'dark' ? 'light' : 'dark'; render();
	});
	shadow.getElementById('noteBtn').addEventListener('click', () => {
		const n = shadow.getElementById('notes'); n.open = true; n.scrollIntoView({ behavior: 'smooth', block: 'center' });
	});
	shadow.getElementById('ctaBtn').addEventListener('click', () => {
		if (!shadow.getElementById('ctaBtn').disabled) nextStep();
	});
	shadow.getElementById('backBtn').addEventListener('click', () => go(state.step - 1));
	shadow.getElementById('secondBtn').addEventListener('click', () => {
		const id = STEPS[Math.min(state.step, STEPS.length - 1)].id;
		const say = m => toast(m);
		// 自检步骤走真实探测；参数步骤本地校验；其余按当前步骤刷新并回报当前状态
		if (id === 'check') {
			callAccessCheck().then(res => {
				state.checkResult = res || null; render();
				const ok = res && res.listen_ok && res.http_ok && res.firewall_ok;
				say(ok ? '自检通过：端口 / HTTP / LAN 放行均正常' : '自检未通过：请检查容器、端口与 LAN 放行规则');
			}).catch(e => say(String(e)));
			return;
		}
		if (id === 'config') {
			const g = gateOf(2);
			say(g.ok ? '已重新检测：端口与镜像参数有效' : '已重新检测：' + g.msg);
			return;
		}
		if (id === 'setup') {
			callSetupStatus().then(res => {
				if (!res || !res.success) { say('初始化状态读取失败'); return; }
				state.setupStatus = !!res.setup_status;
				state.setupAvailable = !!res.setup_available;
				state.setupDatabase = res.database || '';
				state.setupReason = res.setup_reason || '';
				state.setupRootInit = !!res.root_init;
				say(state.setupStatus ? '已重新检测：网关初始化已完成' :
					(state.setupAvailable ? (state.setupRootInit ? '已重新检测：半初始化状态，初始化已阻断' : '已重新检测：管理员尚未创建') :
					'已重新检测：无法读取初始化状态，初始化已阻断 — ' + (state.setupReason || '')));
				render();
			}).catch(e => say(String(e)));
			return;
		}
		if (id === 'access') {
			say('已重新检测：当前接入地址 ' + baseUrl());
			return;
		}
		refresh().then(() => {
			if (id === 'env') {
				say(state.dockerRunning ? '已重新检测：Docker 守护进程运行中' : '已重新检测：Docker 守护进程未运行');
			} else if (id === 'deploy') {
				const sm = { running: '网关容器运行中', absent: '容器未部署', exited: '容器已停止', created: '容器已创建未启动', dead: '容器异常', restarting: '容器重启中', paused: '容器已暂停' };
				let s;
				if (state.stage === 'busy') s = '部署进行中';
				else if (state.stage === 'failed') s = '上次部署失败已回滚';
				else s = sm[state.containerState] || '状态未知';
				say('已重新检测：' + s);
			} else if (id === 'deliver') {
				say('状态已刷新：网关就绪，地址可正常使用');
			} else {
				const n = (state.candidates || []).length;
				const tail = parseInt((state.freeTail || {}).free_gb || '0', 10) || 0;
				let msg;
				if (n) msg = '已重新检测：发现 ' + n + ' 块可用分区';
				else if (tail > 0) msg = '已重新检测：系统盘尾部有 ' + tail + ' GB 未分配空间可自动使用';
				else msg = '已重新检测：未发现可用空闲空间';
				say(msg);
			}
		});
	});
}

/* ---- 内联 CSS（与原型逐字一致，仅选择器 body → .wa-root） ---- */
const CSS = `.wa-root{--ink:#0B0E14;--paper:#F5F7FA;--ember:#FF7A29;--cyan:#2DD4FF;--r:14px;--r-sm:9px}
.wa-root[data-theme="dark"]{--bg:#0B0E14;--bg2:#0E121A;--surface:#151A23;--surface2:#1B2230;--line:#2A3140;--lineSoft:#202735;--text:#F5F7FA;--text2:#A8B1C0;--text3:#6F7A8C;--emberSoft:rgba(255,122,41,.12);--cyanSoft:rgba(45,212,255,.10);--shadow:0 14px 36px rgba(0,0,0,.42);--rail:#11161F;--code:#0C1016}
.wa-root[data-theme="light"]{--bg:#F5F7FA;--bg2:#EDF0F5;--surface:#FFFFFF;--surface2:#F0F3F8;--line:#DDE2EA;--lineSoft:#E9EDF3;--text:#0B0E14;--text2:#4C5666;--text3:#8791A0;--emberSoft:rgba(255,122,41,.10);--cyanSoft:rgba(45,212,255,.13);--shadow:0 10px 26px rgba(16,24,40,.09);--rail:#FFFFFF;--code:#F2F5F9}
.wa-root *{box-sizing:border-box}
.wa-root{margin:0;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-size:14px;line-height:1.65;-webkit-font-smoothing:antialiased}
.wa-root a{color:var(--cyan);text-decoration:none}
.wa-root code,.wa-root .mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.topbar{position:sticky;top:0;z-index:40;background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:blur(14px);border-bottom:1px solid var(--line)}
.topbar-in{max-width:1240px;margin:auto;padding:13px 24px;display:flex;align-items:center;gap:18px;flex-wrap:wrap}
.brand{display:flex;align-items:center;gap:11px;margin-right:auto}
.brand-mark{width:32px;height:32px;border-radius:9px;background:var(--ember);display:grid;place-items:center;color:#0B0E14;font-weight:800;font-size:16px;box-shadow:0 0 0 4px var(--emberSoft)}
.brand-t{font-weight:700;font-size:15px;letter-spacing:.2px}
.brand-s{font-size:11px;color:var(--text3);letter-spacing:.06em}
.seg{display:flex;background:var(--surface2);border:1px solid var(--line);border-radius:10px;padding:3px;gap:2px}
.seg button{border:0;background:transparent;color:var(--text2);padding:6px 14px;border-radius:7px;font-size:12.5px;cursor:pointer;font-weight:600;transition:.18s}
.seg button.on{background:var(--surface);color:var(--text);box-shadow:0 2px 8px rgba(0,0,0,.18)}
.seg button.on.wiz{color:var(--ember)}
.icon-btn{border:1px solid var(--line);background:var(--surface);color:var(--text2);width:34px;height:34px;border-radius:9px;cursor:pointer;font-size:15px;transition:.18s}
.icon-btn:hover{border-color:var(--cyan);color:var(--cyan)}
.wrap{max-width:1240px;margin:auto;padding:26px 24px 130px}
.pagehead{display:flex;align-items:flex-end;gap:16px;margin-bottom:20px;flex-wrap:wrap}
.pagehead h1{margin:0;font-size:23px;letter-spacing:.3px}
.pagehead p{margin:4px 0 0;color:var(--text2);font-size:13px}
.pill{font-size:11px;padding:4px 10px;border-radius:20px;border:1px solid var(--line);color:var(--text3);background:var(--surface)}
.workspace{display:grid;grid-template-columns:minmax(0,1fr) 320px;gap:22px;align-items:start}
.main{min-width:0}
.rail{position:sticky;top:78px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--shadow)}
.eyebrow{font-size:10.5px;letter-spacing:.14em;text-transform:uppercase;color:var(--text3);font-weight:700}
.journey{padding:18px 20px 16px;margin-bottom:20px}
.journey-head{display:flex;align-items:center;gap:12px;margin-bottom:16px}
.journey-head h2{margin:0;font-size:14px;font-weight:700}
.journey-head .meta{margin-left:auto;font-size:12px;color:var(--text3)}
.meta{font-size:12px;color:var(--text3)}
.bar{height:4px;border-radius:4px;background:var(--surface2);overflow:hidden;flex:1;max-width:180px}
.bar>i{display:block;height:100%;background:var(--cyan);border-radius:4px;transition:width .4s}
.phase{margin-bottom:14px}
.phase:last-child{margin-bottom:0}
.phase-label{display:flex;align-items:center;gap:9px;margin-bottom:9px}
.phase-label b{font-size:11.5px;letter-spacing:.06em;color:var(--text2)}
.phase-label span{font-size:11px;color:var(--text3)}
.phase-label i{flex:1;height:1px;background:var(--lineSoft)}
.track{display:grid;gap:8px}
.track.g1{grid-template-columns:repeat(4,minmax(0,1fr))}
.track.g2{grid-template-columns:repeat(3,minmax(0,1fr))}
.node{position:relative;text-align:left;background:var(--surface2);border:1px solid var(--lineSoft);border-radius:10px;padding:10px 11px;cursor:pointer;transition:.2s;color:var(--text2);min-width:0}
.node:hover{border-color:var(--text3);transform:translateY(-1px)}
.node .top{display:flex;align-items:center;gap:7px;margin-bottom:5px}
.dot{width:19px;height:19px;border-radius:50%;display:grid;place-items:center;font-size:10.5px;font-weight:800;border:1.5px solid var(--line);color:var(--text3);flex:none}
.node b{display:block;font-size:12px;color:var(--text);line-height:1.35;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.node small{font-size:10.5px;color:var(--text3)}
.node.done .dot{background:var(--cyanSoft);border-color:var(--cyan);color:var(--cyan)}
.node.done{border-color:color-mix(in srgb,var(--cyan) 32%,var(--lineSoft))}
.node.active{border-color:var(--ember);background:var(--emberSoft);box-shadow:0 0 0 1px var(--ember),0 8px 22px rgba(255,122,41,.16)}
.node.active .dot{background:var(--ember);border-color:var(--ember);color:#0B0E14}
.node.active small{color:var(--ember)}
.node.active::after{content:"";position:absolute;left:14px;right:14px;bottom:-1px;height:2px;background:var(--ember);border-radius:2px}
.journey.compact{padding:12px 18px;display:flex;align-items:center;gap:14px}
.journey.compact .bar{max-width:none}
.done-chip{display:flex;align-items:center;gap:8px;font-size:12.5px;font-weight:600}
.done-chip .dot{background:var(--cyanSoft);border-color:var(--cyan);color:var(--cyan)}
.stepcard{position:relative;overflow:hidden;margin-bottom:20px;border:1px solid var(--ember);box-shadow:0 0 0 3px var(--emberSoft),var(--shadow)}
.stepcard::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--ember)}
.stepcard .inner{padding:22px 24px}
.step-top{display:flex;align-items:center;gap:10px;margin-bottom:6px;flex-wrap:wrap}
.badge{font-size:10.5px;font-weight:800;letter-spacing:.06em;padding:3px 9px;border-radius:6px;background:var(--ember);color:#0B0E14}
.badge.soft{background:var(--emberSoft);color:var(--ember);border:1px solid color-mix(in srgb,var(--ember) 40%,transparent)}
.stepcard h2{margin:2px 0 6px;font-size:19px;letter-spacing:.2px}
.stepcard .lead{margin:0 0 18px;color:var(--text2);font-size:13px;max-width:660px}
.fieldrow{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;margin:14px 0}
.field{background:var(--surface2);border:1px solid var(--line);border-radius:10px;padding:12px 14px}
.field label{display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--text2);font-weight:600;margin-bottom:7px}
.field input,.field select{width:100%;background:var(--code);color:var(--text);border:1px solid var(--line);border-radius:7px;padding:8px 10px;font-size:12.5px;outline:none;font-family:ui-monospace,Consolas,monospace}
.field input:focus,.field select:focus{border-color:var(--cyan)}
.tag-rec{font-size:9.5px;font-weight:800;letter-spacing:.04em;padding:1.5px 6px;border-radius:4px;background:var(--cyanSoft);color:var(--cyan);border:1px solid color-mix(in srgb,var(--cyan) 35%,transparent)}
.pwrow{display:flex;gap:6px;align-items:center}
.pwrow input{flex:1;min-width:0}
.btn.tiny{padding:7px 9px;font-size:11px;white-space:nowrap;background:var(--surface);border:1px solid var(--line);border-radius:6px;color:var(--text2);cursor:pointer}
.btn.tiny:hover{border-color:var(--cyan);color:var(--cyan)}
.field-hint{display:block;font-size:10.5px;color:var(--text3);margin-top:5px}
.hint{font-size:11px;color:var(--text3);margin-top:6px}
.opts{display:grid;gap:10px;margin:14px 0}
.opt{display:flex;gap:12px;align-items:flex-start;background:var(--surface2);border:1px solid var(--line);border-radius:11px;padding:13px 15px;cursor:pointer;transition:.18s}
.opt:hover{border-color:var(--text3)}
.opt.on{border-color:var(--cyan);background:var(--cyanSoft);box-shadow:0 0 0 1px var(--cyan)}
.opt .radio{width:17px;height:17px;border-radius:50%;border:1.5px solid var(--text3);flex:none;margin-top:2px;display:grid;place-items:center;font-size:10px;color:transparent}
.opt.on .radio{border-color:var(--cyan);background:var(--cyan);color:#0B0E14}
.opt .body{flex:1;min-width:0}
.opt .body b{font-size:13px}
.opt .body b .tag-rec{margin-left:8px;vertical-align:middle}
.opt .body p{margin:4px 0 0;font-size:11.5px;color:var(--text2);line-height:1.55}
.advanced{border:1px dashed var(--line);border-radius:10px;padding:0;margin:12px 0;overflow:hidden}
.advanced summary{padding:11px 15px;cursor:pointer;font-size:12px;color:var(--text2);font-weight:600;list-style:none;display:flex;align-items:center;gap:8px}
.advanced summary::-webkit-details-marker{display:none}
.advanced summary::before{content:"▸";color:var(--text3);transition:.2s}
.advanced[open] summary::before{transform:rotate(90deg)}
.advanced .adv-body{padding:0 15px 15px}
.checks{margin:14px 0;display:grid;gap:8px}
.chk{display:flex;align-items:center;gap:10px;font-size:12.5px;padding:9px 12px;border-radius:9px;background:var(--surface2);border:1px solid var(--line)}
.chk .s{width:18px;height:18px;border-radius:50%;display:grid;place-items:center;font-size:11px;font-weight:800;flex:none}
.chk.ok .s{background:var(--cyanSoft);color:var(--cyan);border:1px solid var(--cyan)}
.chk.pending .s{background:var(--surface);color:var(--text3);border:1px solid var(--line)}
.chk.bad .s{background:var(--emberSoft);color:var(--ember);border:1px solid var(--ember)}
.chk.bad{border-color:color-mix(in srgb,var(--ember) 45%,var(--line))}
.chk.ok{color:var(--text)}
.chk.pending{color:var(--text3)}
.chk.bad{color:var(--text)}
.chk small{margin-left:auto;color:var(--text3);font-size:11px}
.busybox{margin:16px 0}
.busybar{height:7px;border-radius:7px;background:var(--surface2);overflow:hidden}
.busybar i{display:block;height:100%;width:0;background:linear-gradient(90deg,var(--ember),var(--cyan));border-radius:7px;transition:width .5s;position:relative;overflow:hidden}
.busybar i.indet::after{content:'';position:absolute;inset:0;background:linear-gradient(90deg,transparent,rgba(255,255,255,.45),transparent);transform:translateX(-100%);animation:bshimmer 1.6s linear infinite}
@keyframes bshimmer{to{transform:translateX(100%)}}
.busyhead{display:flex;align-items:center;gap:9px;margin-bottom:10px}
.busyhead b{font-size:13.5px;color:var(--text);font-weight:600}
.busyhead .elapsed{margin-left:auto;font-size:11.5px;color:var(--text3);font-variant-numeric:tabular-nums}
.spin{width:13px;height:13px;border-radius:50%;border:2px solid var(--line);border-top-color:var(--cyan);animation:bspin .9s linear infinite;flex:none}
@keyframes bspin{to{transform:rotate(360deg)}}
.busyhint{font-size:12px;color:var(--text2);margin-top:10px;line-height:1.6}
.busyout{display:flex;gap:8px;align-items:baseline;margin-top:8px;padding:7px 10px;border-radius:7px;background:var(--code);border:1px solid var(--line)}
.busyout span{font-size:10.5px;color:var(--text3);letter-spacing:.04em;text-transform:uppercase;flex:none}
.busyout code{font-size:11px;color:var(--text2);word-break:break-all;font-family:ui-monospace,Consolas,monospace}
.busyfoot{font-size:11.5px;color:var(--text3);margin-top:12px}
.busylist{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
.busylist span{font-size:11px;padding:4px 9px;border-radius:6px;background:var(--surface2);border:1px solid var(--line);color:var(--text3)}
.busylist span.on{color:var(--cyan);border-color:var(--cyan);background:var(--cyanSoft)}
.busylist span.done{color:var(--text2)}
.actionbar{position:sticky;bottom:0;z-index:35;background:color-mix(in srgb,var(--bg) 90%,transparent);backdrop-filter:blur(14px);border-top:1px solid var(--line);margin-top:22px}
.actionbar-in{max-width:1240px;margin:auto;padding:13px 24px;display:flex;align-items:center;gap:14px}
.gate{font-size:12px;color:var(--text3);display:flex;align-items:center;gap:7px;margin-right:auto;min-width:0}
.gate .gd{width:8px;height:8px;border-radius:50%;background:var(--text3);flex:none}
.gate.ok{color:var(--cyan)}.gate.ok .gd{background:var(--cyan);box-shadow:0 0 8px var(--cyan)}
.gate.warn{color:var(--ember)}.gate.warn .gd{background:var(--ember)}
.btn{border:1px solid var(--line);background:var(--surface);color:var(--text2);padding:9px 16px;border-radius:9px;font-size:12.5px;font-weight:600;cursor:pointer;transition:.18s;white-space:nowrap}
.btn:hover{border-color:var(--text2);color:var(--text)}
.btn.ghost{background:transparent;border-color:transparent}
.btn.ghost:hover{background:var(--surface2)}
.btn.primary{background:var(--ember);border-color:var(--ember);color:#0B0E14;font-weight:800;box-shadow:0 3px 10px rgba(255,122,41,.18)}
.btn.primary:hover{filter:brightness(1.07)}
.btn.disabled,.btn:disabled{background:var(--surface2)!important;border-color:var(--line)!important;color:var(--text3)!important;box-shadow:none!important;animation:none!important;cursor:not-allowed}
.btn.cyan{background:var(--cyan);border-color:var(--cyan);color:#0B0E14;font-weight:800}
.rail .card{padding:0;overflow:hidden}
.rail-head{padding:15px 17px 13px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:9px;background:var(--rail)}
.rail-head .ic{width:24px;height:24px;border-radius:7px;background:var(--cyanSoft);color:var(--cyan);display:grid;place-items:center;font-size:13px;font-weight:800}
.rail-head b{font-size:13px}
.rail-head span{margin-left:auto;font-size:10.5px;color:var(--text3)}
.rail-body{padding:15px 17px 17px}
.rail-sec{margin-bottom:16px}
.rail-sec:last-child{margin-bottom:0}
.rail-sec h4{margin:0 0 6px;font-size:10.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--cyan);font-weight:800}
.rail-sec p{margin:0;font-size:12px;color:var(--text2);line-height:1.72}
.rail-sec ul{margin:0;padding-left:17px}
.rail-sec li{font-size:11.5px;color:var(--text2);margin:5px 0;line-height:1.6}
.rail-sec li::marker{color:var(--ember)}
.rail-note{background:var(--emberSoft);border-left:2px solid var(--ember);border-radius:0 7px 7px 0;padding:9px 11px;font-size:11.5px;color:var(--text2);line-height:1.6}
.rail-link{display:block;font-size:11.5px;padding:6px 0;border-bottom:1px dashed var(--lineSoft)}
.section-title{display:flex;align-items:center;gap:10px;margin:24px 0 12px}
.section-title h3{margin:0;font-size:13.5px}
.section-title i{flex:1;height:1px;background:var(--lineSoft)}
.section-title small{font-size:11px;color:var(--text3)}
.health{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}
.hcard{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:15px 16px;position:relative;overflow:hidden}
.hcard::after{content:"";position:absolute;right:-18px;top:-18px;width:60px;height:60px;border-radius:50%;background:var(--cyanSoft)}
.hcard .k{font-size:11px;color:var(--text3);position:relative}
.hcard .v{font-size:15px;font-weight:700;margin-top:7px;display:flex;align-items:center;gap:7px;position:relative}
.hcard .v .led{width:8px;height:8px;border-radius:50%;background:var(--cyan);box-shadow:0 0 9px var(--cyan)}
.hcard .v.bad{color:var(--ember)}
.hcard .v.bad .led{background:var(--ember);box-shadow:0 0 9px var(--ember)}
.hcard .sub{font-size:10.5px;color:var(--text3);margin-top:4px;position:relative}
.hcard-fix{margin-top:10px;padding:5px 11px;font-size:11.5px;position:relative;animation:none}
.deliver{background:linear-gradient(135deg,var(--surface),var(--surface2));border:1px solid var(--cyan);border-radius:var(--r);padding:22px 24px;position:relative;overflow:hidden;box-shadow:0 0 0 3px var(--cyanSoft)}
.deliver::before{content:"";position:absolute;left:0;top:0;bottom:0;width:4px;background:var(--cyan)}
.deliver h3{margin:0 0 4px;font-size:13px;color:var(--cyan);letter-spacing:.05em}
.deliver .big{font-size:20px;font-weight:700;letter-spacing:.3px;margin:12px 0 4px;word-break:break-all}
.deliver .cap{font-size:11.5px;color:var(--text3)}
.deliver-acts{display:flex;gap:9px;flex-wrap:wrap;margin-top:16px}
.copyrow{display:flex;align-items:center;gap:10px;background:var(--code);border:1px solid var(--line);border-radius:9px;padding:9px 12px;margin-top:12px}
.copyrow code{flex:1;font-size:12.5px;color:var(--text);word-break:break-all}
.ops{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.op{background:var(--surface);border:1px solid var(--line);border-radius:11px;padding:14px;cursor:pointer;transition:.18s}
.op:hover{border-color:var(--cyan);transform:translateY(-1px)}
.op b{font-size:12.5px;display:block}
.op p{margin:5px 0 0;font-size:11px;color:var(--text3);line-height:1.5}
.op .ar{float:right;color:var(--text3);font-size:13px}
.op.danger:hover{border-color:var(--ember)}
.op.danger b{color:var(--ember)}
.strip{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:1px;background:var(--line);border:1px solid var(--line);border-radius:11px;overflow:hidden;margin-top:12px}
.strip div{background:var(--surface);padding:11px 14px}
.strip .k{font-size:10.5px;color:var(--text3)}
.strip .v{font-size:12px;margin-top:3px;word-break:break-all}
details.guide{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:0;overflow:hidden}
details.guide summary{padding:13px 16px;cursor:pointer;font-size:12.5px;font-weight:600;list-style:none;display:flex;align-items:center;gap:9px}
details.guide summary::-webkit-details-marker{display:none}
details.guide summary::before{content:"▸";color:var(--cyan)}
details.guide[open] summary::before{transform:rotate(90deg)}
details.guide ol{margin:0;padding:6px 20px 18px 38px;color:var(--text2);font-size:12px;line-height:1.9}
.notes{margin-top:34px;border:1px dashed var(--line);border-radius:12px;padding:0;overflow:hidden;background:transparent}
.notes summary{padding:13px 17px;cursor:pointer;font-size:12.5px;color:var(--text2);font-weight:600;list-style:none}
.notes summary::-webkit-details-marker{display:none}
.notes .nb{padding:0 17px 18px;font-size:12px;color:var(--text2);line-height:1.85}
.notes p{margin:8px 0}
.opmask{position:fixed;inset:0;background:rgba(6,9,14,.74);backdrop-filter:blur(3px);z-index:90;display:flex;align-items:center;justify-content:center;padding:24px}
.opbox{width:min(440px,100%);background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:22px;box-shadow:var(--shadow)}
.opbox .oph{display:flex;align-items:center;gap:12px;font-size:15px;font-weight:700;color:var(--text)}
.opbox .ophint{margin-top:12px;font-size:12px;color:var(--text2);line-height:1.75}
.opbox .opline{height:3px;border-radius:3px;background:var(--surface2);overflow:hidden;margin:16px 0 10px}
.opbox .opline i{display:block;height:100%;width:35%;border-radius:3px;background:var(--ember);animation:opflow 1.3s ease-in-out infinite}
@keyframes opflow{0%{transform:translateX(-100%)}100%{transform:translateX(300%)}}
.opbox .opfoot{display:flex;justify-content:space-between;font-size:11px;color:var(--text3)}
.opbox .opelapsed{color:var(--cyan);font-variant-numeric:tabular-nums}
.toast{position:sticky;left:50%;bottom:70px;transform:translateX(-50%) translateY(12px);opacity:0;background:var(--surface);border:1px solid var(--cyan);color:var(--text);padding:9px 18px;border-radius:9px;font-size:12.5px;z-index:100;pointer-events:none;transition:.25s;box-shadow:var(--shadow);width:max-content;margin:auto}
.toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
.console-foot{display:flex;align-items:center;gap:10px;margin-top:14px;color:var(--text3);font-size:11.5px}
.console-foot .reconfig{padding:5px 10px;border-color:transparent;background:transparent;animation:none}
@media(max-width:980px){.workspace{grid-template-columns:1fr}.rail{position:static;order:-1}.track.g1,.track.g2{grid-template-columns:repeat(2,minmax(0,1fr))}.health,.ops,.strip,.fieldrow{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:560px){.track.g1,.track.g2,.health,.ops,.strip,.fieldrow{grid-template-columns:1fr}.actionbar-in{padding:10px 14px;gap:8px}.gate{display:none}}`;

/* ---- 构建 Shadow DOM 骨架 ---- */
function buildShell(host) {
	shadow = host.attachShadow({ mode: 'open' });
	shadow.innerHTML = `<style>${CSS}</style>
		<div class="wa-root" id="wa-root" data-theme="dark">
			<div class="topbar"><div class="topbar-in">
				<div class="brand"><div class="brand-mark">A</div><div><div class="brand-t">AI 网关</div><div class="brand-s">WrtAfterAI · 服务</div></div></div>
				<div class="seg" id="modeSeg">
					<button data-mode="wizard" class="on wiz">配置向导</button>
					<button data-mode="console">管理中心</button>
				</div>
				<button class="icon-btn" id="themeBtn" title="切换深浅主题">◐</button>
				<button class="icon-btn" id="noteBtn" title="设计说明">?</button>
			</div></div>
			<div class="wrap">
				<div class="pagehead">
					<div><h1 id="pageTitle">把 AI 网关跑起来</h1><p id="pageSub">按引导完成部署，拿到可给客户端使用的统一接入地址。</p></div>
					<span class="pill" id="modePill">引导模式</span>
				</div>
				<div class="workspace"><div class="main" id="main"></div><aside class="rail" id="rail"></aside></div>
				<details class="notes" id="notes"><summary>设计说明 · 信息架构决策与一致性契约（点击展开）</summary><div class="nb" id="noteBody"></div></details>
			</div>
			<div class="actionbar"><div class="actionbar-in">
				<div class="gate" id="gate"></div>
				<button class="btn ghost" id="backBtn">← 上一步</button>
				<button class="btn" id="secondBtn">重新检测</button>
				<button class="btn primary" id="ctaBtn">下一步</button>
			</div></div>
			<div class="toast" id="wa-toast"></div>
		</div>`;
	E0 = host;
	bindEvents();
}

return view.extend({
	load: function() {
		return Promise.all([
			L.resolveDefault(callStatus(), {}),
			L.resolveDefault(callCandidates(), { candidates: [] }),
			L.resolveDefault(callSetupStatus(), {})
		]);
	},
	render: function(data) {
		applyStatus(data && data[0]);
		state.candidates = (data && data[1] && data[1].candidates) || [];
		state.freeTail = (data && data[1] && data[1].free_tail) || null;
		const su0 = data && data[2];
		if (su0 && su0.success) {
			state.setupStatus = !!su0.setup_status;
			state.setupAvailable = !!su0.setup_available;
			state.setupDatabase = su0.database || '';
			state.setupReason = su0.setup_reason || '';
			state.setupRootInit = !!su0.root_init;
		}
		if (!state.manualDev) state.manualDev = pickSafestCandidate(state.candidates);
		const host = E('div', { 'class': 'wa-aigw-shell' });
		buildShell(host);
		render();
		if (state.stage === 'busy') {
			if (!timer) timer = setInterval(refresh, 2500);
			if (!ticker) ticker = setInterval(tick, 1000);
		}
		return host;
	},
	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
