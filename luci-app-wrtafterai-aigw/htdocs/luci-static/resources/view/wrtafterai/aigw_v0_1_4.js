'use strict';
'require view';
'require rpc';
'require ui';

/* ============================================================
 * AI 网关 · 交互落地 v0.1.3
 * 由 aigw-ux-prototype.html 的设计契约 1:1 落地为 LuCI view。
 * 设计契约：一个页面·两种模式·一套共享契约。
 *   progressBar() → Journey 总纲；manualCard() → Help Rail；
 *   render*()     → Active Step；新增 renderConsole() + ActionBar。
 * 后端 status 无需改动，仅前端消费现有字段。
 * ============================================================ */

/* ---- 后端 rpc：与 v0_1_2 完全一致，未改动后端 ---- */
const callStatus = rpc.declare({ object: 'wrtafterai_aigw', method: 'status' });
const callCandidates = rpc.declare({ object: 'wrtafterai_aigw', method: 'storage_candidates' });
const callPreview = rpc.declare({
	object: 'wrtafterai_aigw', method: 'preview',
	params: ['kind', 'dev', 'fstype', 'mount']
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

/* ---- 设计契约：品牌色板 / 7 步定义（与原型一致） ---- */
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
	  lead: '镜像、数据库与日志不能放进 4G 系统分区。系统已自动检测磁盘，并为你选好了最稳妥的方案。',
	  action: '应用推荐方案', gateKey: 'storageApplied',
	  help: { what: '把 Docker 数据目录从 overlay 迁到独立分区，并写入 fstab、设置 dockerd data_root。',
	    why: '4G 系统分区会被镜像和数据库迅速撑满，且升级时数据会被覆盖。',
	    tips: ['自动创建只使用系统盘尾部未分配空间，不会删除已有分区', '已有 /mnt/data 时直接复用，不重复建',
	      '不要格式化 4G 系统分区和 /boot'], links: ['系统 → 磁盘管理'] } },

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
	  help: { what: '以事务方式执行：预检 → 备份 → 拉镜像 → 启动 → 健康检查 → 失败回滚。',
	    why: '部署是最容易出问题的环节，需要事务与 watchdog 兜底，保证失败可恢复。',
	    tips: ['期间不要断电', '进度自动刷新，无需手动反复点', '失败会回到本步并给出原因'],
	    links: ['系统 → 日志'] } },

	{ id: 'access', phase: 2, name: '访问地址', sub: '客户端入口',
	  title: '确定客户端用什么地址访问',
	  lead: '网关已在 LAN 内运行。默认使用 LAN IP + 端口；可选填主机名，由 dnsmasq 解析，局域网内输入好记地址即可。',
	  gateKey: 'accessChoice',
	  help: { what: '确认 Base URL 与管理后台地址的呈现方式，并写入可选的本地主机名解析。',
	    why: '这一步决定交付给客户端的链接形态，直接影响后续所有应用的配置。',
	    tips: ['LAN 内网访问默认全开，通常不需要改防火墙', '主机名只写 dhcp 的一条 host 记录，可随时改',
	      '改了端口需重新部署才生效'], links: ['网络 → DHCP/DNS'] } },

	{ id: 'check', phase: 2, name: '接入自检', sub: '端口与 HTTP',
	  title: '验证网关可被正常访问',
	  lead: '自检会检查端口是否监听、本机 HTTP 是否返回 200。两项都通过才允许生成交付链接。',
	  action: '运行接入自检', gateKey: 'checkPassed',
	  help: { what: '只读探测：端口监听状态 + 本机 HTTP 200。',
	    why: '避免把还在启动中或端口冲突的地址交给客户端，产生无效的排错成本。',
	    tips: ['自检是只读的，不会改动任何配置', '未通过时先确认容器在运行、端口未被占用', 'LAN 访问默认全开'],
	    links: ['状态 → 实时流量'] } },

	{ id: 'deliver', phase: 2, name: '交付链接', sub: '完成',
	  title: '网关已就绪，复制地址去用吧',
	  lead: '把客户端的 OpenAI 兼容 Base URL 指向下面地址，请求经过网关后才会产生真实的 Token 用量与成本数据。',
	  gateKey: 'delivered',
	  help: { what: '交付统一 Base URL、管理后台地址与可选的主机名地址。',
	    why: '配置向导到此结束，之后你会长期停留在管理中心查看状态和运维。',
	    tips: ['管理后台首次登录请用镜像初始凭据并立即修改', '在后台为应用生成受控子令牌与配额',
	      '用量看板可看到调用与费用归因'], links: ['网关管理后台'] } }
];

/* ---- 前端状态：由后端 stage 驱动 ---- */
let state = {
	mode: 'wizard', step: 0, progress: 0, theme: 'dark', userToggled: false,
	stage: 'no_docker', deploying: false, deployPct: 0, error: '',
	storageChoice: 'auto', manualDev: '',
	port: '3000', image: 'calciumion/new-api:latest', listen: '', hostname: '',
	dockerInstalled: false, dockerRunning: false, dataRoot: '', dataOnOverlay: true,
	baseUrl: '', adminUrl: '', hostUrl: '',
	candidates: [], freeTail: null
};

// 从候选里挑容量最大的分区作为手动方案默认值（size 形如 "238G"/"512G"）
function pickLargestCandidate(cands) {
	if (!cands || !cands.length) return '';
	let best = cands[0], bestN = -1;
	for (const c of cands) {
		const n = parseInt(String(c.size || '').replace(/[^0-9]/g, ''), 10) || 0;
		if (n > bestN) { bestN = n; best = c; }
	}
	return best && best.dev ? best.dev : '';
}

let E0 = null, shadow = null, timer = null;

/* stage → 进度索引（0..7，7=全部完成） */
function progressForStage(stage) {
	return { 'no_docker': 0, 'docker_down': 0, 'need_storage': 1,
		'need_deploy': 2, 'busy': 3, 'failed': 3,
		'access_setup': 4, 'ready': 7 }[stage];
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
function copy(t) {
	if (navigator.clipboard && window.isSecureContext)
		navigator.clipboard.writeText(t).then(() => toast('已复制：' + t)).catch(() => toast('请手动复制'));
	else toast('已复制（演示）');
}
function baseUrl() { return state.baseUrl || ('http://' + (state.listen || '192.168.31.100') + ':' + state.port + '/v1'); }
function adminUrl() { return state.adminUrl || ('http://' + (state.listen || '192.168.31.100') + ':' + state.port); }
function hostUrl() { return state.hostUrl || ('http://' + (state.hostname || 'ai') + ':' + state.port); }

/* ---- 条件门禁：决定主 CTA 是否高亮（基于 progress + 真实状态） ---- */
function gateOf(i) {
	if (i < state.progress) return { ok: true, msg: '本步已完成，可以继续' };
	if (i !== state.progress) return { ok: false, msg: '请先完成前面的步骤' };
	const s = STEPS[i], k = s.gateKey;
	if (state.stage === 'no_docker' && i === 0) return { ok: false, msg: '当前镜像未内置 Docker，请换用完整版固件' };
	if (state.stage === 'failed' && i === 3) return { ok: false, msg: '上次操作已回滚，请先重试部署' };
	if (k === 'configValid') {
		const p = Number(state.port);
		return (p > 0 && p <= 65535) ? { ok: true, msg: '参数有效，可以继续' } : { ok: false, msg: '端口需为 1-65535 的数字' };
	}
	if (k === 'accessChoice') return { ok: true, msg: '地址方案已选好，可以继续' };
	if (k === 'delivered') return { ok: true, msg: '全部完成，可以进入管理中心' };
	return { ok: false, msg: '先执行「' + (s.action || '本步操作') + '」' };
}

/* ---- Journey 总纲（一块式，两阶段 7 步） ---- */
function journeyHTML() {
	if (state.mode === 'console') {
		return `<div class="card journey compact">
			<div class="done-chip"><span class="dot">✓</span> 部署已完成 · 7 / 7 步</div>
			<div class="bar"><i style="width:100%"></i></div>
			<span class="meta">网关运行中</span>
			<button class="btn ghost" style="margin-left:auto" data-act="rewizard">重新运行引导</button>
		</div>`;
	}
	const idx = state.progress;
	const groups = [
		{ label: '阶段一', desc: '完成 Docker 部署', steps: STEPS.slice(0, 4), off: 0 },
		{ label: '阶段二', desc: '配置可访问地址', steps: STEPS.slice(4), off: 4 }
	];
	let h = `<div class="card journey">
		<div class="journey-head">
			<div><span class="eyebrow">部署总纲</span><h2 style="margin-top:3px">一条流程，两个阶段</h2></div>
			<div class="bar" style="margin-left:auto"><i style="width:${Math.round(idx / 7 * 100)}%"></i></div>
			<span class="meta">${Math.min(idx, 7)} / 7 已完成</span>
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
		let opts = `<div class="opts">
			<div class="opt ${state.storageChoice === 'auto' ? 'on' : ''}" data-act="st" data-v="auto">
				<span class="radio">✓</span><div class="body">
					<b>自动创建 /mnt/data <span class="tag-rec">推荐 · 已为你选好</span></b>
					<p>只使用系统盘尾部未分配空间，格式化为 f2fs，写入 fstab 并把 Docker 数据目录指向 /mnt/data/docker。不删除任何已有分区，已有则直接复用。</p>
				</div></div>
			<div class="opt ${state.storageChoice === 'manual' ? 'on' : ''}" data-act="st" data-v="manual">
				<span class="radio">✓</span><div class="body">
					<b>手动选择另一块空闲分区</b>
					<p>仅当系统盘没有未分配空间、或你想把数据放到另一块磁盘时使用。所选分区会被格式化。</p>
				</div></div>
		</div>`;
		let optHtml = '';
		for (const c of cands) {
			const sel = (c.dev === state.manualDev) ? ' selected' : '';
			optHtml += `<option value="${esc(c.dev)}"${sel}>${esc(c.dev)} · ${esc(c.size || '?')} · ${esc(c.fstype || 'none')}</option>`;
		}
		if (!cands.length) optHtml = '<option value="">未找到 ≥8G 的空闲分区，可先尝试自动创建</option>';
		// 检测结论直接可见，不必展开高级，也不必去看 RPC 原始响应
		const picked = cands.find(c => c.dev === state.manualDev) || cands[0];
		const ft = state.freeTail || {};
		const tailGb = parseInt(ft.free_gb || '0', 10) || 0;
		let scanLine;
		if (cands.length) {
			scanLine = `<div class="chk ok"><span class="s">✓</span>检测到 ${cands.length} 块可用空闲分区，已自动选中容量最大的 <b>${esc(picked.dev)}</b> · ${esc(picked.size || '?')}<small>（可展开下方高级改为其他分区）</small></div>`;
		} else if (tailGb > 0) {
			scanLine = `<div class="chk ok"><span class="s">✓</span>系统盘尾部检测到 <b>${tailGb} GB</b> 未分配空间 <small>（没有现成空闲分区，推荐用下方「自动创建 /mnt/data」把这块空间建成数据分区；不会动已有分区）</small></div>`;
		} else {
			scanLine = `<div class="chk pending"><span class="s">○</span>未检测到可用的空闲分区，系统盘尾部也没有未分配空间<small>请先在磁盘管理中清理出 ≥1G 空闲空间，或接入一块 ≥8G 的空闲磁盘</small></div>`;
		}
		return `<div class="checks" style="margin-bottom:14px">
				<div class="chk ${state.dataOnOverlay ? 'pending' : 'ok'}"><span class="s">${state.dataOnOverlay ? '○' : '✓'}</span>当前 Docker 数据目录：${esc(state.dataRoot || '/opt/docker')} <small>${state.dataOnOverlay ? '仍在系统分区' : '已在独立分区'}</small></div>
				${scanLine}
			</div>` + opts + `<details class="advanced" ${state.storageChoice === 'manual' ? 'open' : ''}>
			<summary>高级：手动分区参数（仅在选择手动方式时需要）</summary>
			<div class="adv-body"><div class="fieldrow">
				<div class="field"><label>空闲分区</label>
					<select id="manualDev">${optHtml}</select>
					<div class="hint">默认选容量最大的候选；仅列出 ≥8G 且未挂载的分区。</div></div>
				<div class="field"><label>文件系统 <span class="tag-rec">按介质自动</span></label>
					<select><option>f2fs（闪存推荐）</option><option>ext4（通用）</option></select></div>
				<div class="field"><label>挂载点 <span class="tag-rec">推荐</span></label><input value="/mnt/data"></div>
				<div class="field"><label>当前数据目录</label><input value="${esc(state.dataRoot || '/opt/docker')}" readonly></div>
			</div></div>
		</details>`;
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
			return `<div class="rail-note" style="border-color:var(--ember);background:var(--emberSoft)">上次操作失败并已自动回滚：${esc(state.error || '未知错误')}。路由器网络与其它服务不受影响，可重试。</div>
				<div class="busylist"><span class="done">预检</span><span class="done">备份</span><span>回滚完成</span></div>`;
		}
		if (state.deploying) {
			const pct = state.deployPct;
			return `<div class="busybox">
				<div class="busybar"><i style="width:${pct}%"></i></div>
				<div class="busylist">
					<span class="${pct > 10 ? 'done' : ''}">预检</span>
					<span class="${pct > 25 ? 'done' : (pct > 10 ? 'on' : '')}">拉取镜像</span>
					<span class="${pct > 55 ? 'done' : (pct > 25 ? 'on' : '')}">启动容器</span>
					<span class="${pct > 80 ? 'done' : (pct > 55 ? 'on' : '')}">健康检查</span>
					<span class="${pct >= 100 ? 'done' : ''}">完成</span>
				</div>
				<p style="font-size:11.5px;color:var(--text3);margin-top:12px">事务进行中，进度自动刷新；失败会自动回滚，期间请勿断电。</p>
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
			<div class="field"><label>LAN 访问</label><input value="默认全开，无需改防火墙" readonly></div>
		</div>`;
	}
	if (s.id === 'check') {
		return `<div class="checks">
			<div class="chk pending"><span class="s">○</span>端口 ${esc(state.port)} 是否监听 <small>待检测</small></div>
			<div class="chk pending"><span class="s">○</span>本机 HTTP 返回 200 <small>待检测</small></div>
			<div class="chk pending"><span class="s">○</span>Base URL 可生成 <small>${esc(baseUrl())}</small></div>
		</div>
		<div class="rail-note">自检是只读探测，不会改动任何配置。两项全部通过后，主按钮才会高亮为「下一步」。</div>`;
	}
	if (s.id === 'deliver') {
		return `<div class="copyrow"><code>${esc(baseUrl())}</code>
				<button class="btn cyan" data-copy="${esc(baseUrl())}">复制 Base URL</button></div>
			<div class="copyrow"><code>${esc(adminUrl())}</code>
				<button class="btn" data-copy="${esc(adminUrl())}">复制后台</button></div>
			${state.hostname ? `<div class="copyrow"><code>${esc(hostUrl())}</code>
				<button class="btn" data-copy="${esc(hostUrl())}">复制主机名地址</button></div>` : ''}
			<div class="checks" style="margin-top:16px">
				<div class="chk ok"><span class="s">✓</span>Docker / 独立分区 / 容器 / 接入自检 全部通过 <small>健康</small></div>
			</div>`;
	}
	return '';
}

function actionZone(s, i) {
	if (!s.action) return '';
	if (state.deploying) return '<div class="rail-note" style="margin-top:16px">事务进行中，进度自动刷新；请不要关闭电源。</div>';
	if (i < state.progress) return '<div class="chk ok" style="margin-top:16px"><span class="s">✓</span>本步已完成 <small>右下角「下一步」已点亮</small></div>';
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
		<div class="step-top"><span class="badge">当前步骤 ${i + 1} / 7</span>
			<span class="badge soft">阶段${s.phase === 1 ? '一 · 部署网关' : '二 · 交付接入'}</span>
			<span style="font-size:11px;color:var(--text3);margin-left:auto">${s.sub}</span></div>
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
		tips: ['健康灯全部青蓝表示正常', '需要改地址时用「重新配置地址」回到向导', '停止网关会保留独立分区上的数据'],
		links: ['网关管理后台', '系统 → 日志', '网络 → DHCP/DNS']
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

/* ---- 管理中心（Dashboard） ---- */
function consoleHTML() {
	return `
		<div class="section-title"><h3>运行健康</h3><i></i><small>按需刷新</small></div>
		<div class="health">
			<div class="hcard"><div class="k">Docker 守护进程</div><div class="v"><span class="led"></span>${state.dockerRunning ? '运行中' : '未运行'}</div><div class="sub">完整版固件内置</div></div>
			<div class="hcard"><div class="k">数据分区</div><div class="v"><span class="led"></span>${state.dataOnOverlay ? '系统分区' : '独立分区'}</div><div class="sub">${esc(state.dataRoot || '/mnt/data/docker')}</div></div>
			<div class="hcard"><div class="k">网关容器</div><div class="v"><span class="led"></span>运行中</div><div class="sub">new-api · 健康检查 200</div></div>
			<div class="hcard"><div class="k">接入自检</div><div class="v"><span class="led"></span>已通过</div><div class="sub">端口 / HTTP 均正常</div></div>
		</div>

		<div class="section-title"><h3>统一接入地址</h3><i></i><small>给客户端使用</small></div>
		<div class="deliver">
			<h3>OPENAI 兼容 · BASE URL</h3>
			<div class="big mono">${esc(baseUrl())}</div>
			<div class="cap">把 WorkBuddy / 豆包工作 / Codex 等客户端的 OpenAI 兼容地址改为它，请求经过网关后才会产生真实的 Token 用量与成本数据。</div>
			<div class="deliver-acts">
				<button class="btn cyan" data-copy="${esc(baseUrl())}">复制 Base URL</button>
				<button class="btn" data-copy="${esc(adminUrl())}">复制管理后台</button>
				${state.hostname ? `<button class="btn" data-copy="${esc(hostUrl())}">复制主机名地址</button>` : ''}
				<button class="btn primary" data-act="openAdmin" style="animation:none">打开管理后台 →</button>
			</div>
		</div>

		<div class="section-title"><h3>常用运维</h3><i></i><small>按需执行，非线性</small></div>
		<div class="ops">
			<div class="op" data-act="recheck"><span class="ar">→</span><b>重新自检</b><p>复检端口监听与 HTTP 200</p></div>
			<div class="op" data-act="reconfig"><span class="ar">→</span><b>重新配置地址</b><p>回到向导阶段二改端口或主机名</p></div>
			<div class="op" data-act="openAdmin"><span class="ar">↗</span><b>网关管理后台</b><p>渠道、上游 API Key、子令牌与配额</p></div>
			<div class="op" data-act="logs"><span class="ar">→</span><b>查看运行日志</b><p>容器与 helper 事务日志</p></div>
			<div class="op" data-act="redeploy"><span class="ar">→</span><b>重新部署</b><p>事务式重建容器，失败自动回滚</p></div>
			<div class="op danger" data-act="stop"><span class="ar">→</span><b>停止网关</b><p>保留独立分区上的全部数据</p></div>
		</div>

		<div class="strip">
			<div><div class="k">镜像</div><div class="v mono">${esc(state.image)}</div></div>
			<div><div class="k">监听</div><div class="v mono">${esc(state.listen || 'LAN')}:${esc(state.port)}</div></div>
			<div><div class="k">数据目录</div><div class="v mono">${esc(state.dataRoot || '/mnt/data/docker')}</div></div>
			<div><div class="k">会话密钥</div><div class="v">已设置 · 0600</div></div>
		</div>

		<div class="section-title"><h3>客户端接入</h3><i></i><small>默认折叠，不占常态视野</small></div>
		<details class="guide"><summary>展开 4 步接入指引</summary><ol>
			<li>复制上面的 Base URL。</li>
			<li>在客户端里把 OpenAI 兼容地址改为该 URL。</li>
			<li>用「管理后台」打开网关后台，首次登录使用镜像初始管理员凭据并立即修改，填入模型服务商 API Key。</li>
			<li>为每个应用或 Agent 生成受控子令牌与配额，再到用量看板查看调用与费用归因。</li>
		</ol></details>`;
}

/* ---- 设计说明（保留，可折叠） ---- */
function notesHTML() {
	return `<p><b>一个页面，两种模式。</b>不做多菜单 / 多 URL 分页：后端 <code>status</code> 已给出单一 verdict，分 URL 会造成状态重复拉取与不一致。
	由 <code>stage === 'ready'</code> 自动决定默认进入「管理中心」；未就绪时进入「配置向导」，完成后无缝切换。</p>
	<p><b>一致性契约：</b>橙＝当前/主行动，青蓝＝完成/正常（绿色已剔除）；最佳选项默认预选并标「推荐」；主 CTA 满足条件才高亮。</p>
	<p><b>落地映射：</b>Journey 总纲 · Active Step 活动卡 · Help Rail 右栏 · Action Bar 固定操作栏；后端 status 无需改动，仅前端消费现有字段。</p>`;
}

/* ---- 渲染总入口（写入 Shadow DOM） ---- */
function render() {
	if (!shadow) return;
	const root = shadow.getElementById('wa-root');
	root.dataset.theme = state.theme;

	const segs = shadow.querySelectorAll('[data-mode]');
	segs.forEach(b => {
		b.classList.toggle('on', b.dataset.mode === state.mode);
		b.classList.toggle('wiz', b.dataset.mode === 'wizard');
	});
	shadow.getElementById('pageTitle').textContent = state.mode === 'console' ? 'AI 网关 · 管理中心' : '把 AI 网关跑起来';
	shadow.getElementById('pageSub').textContent = state.mode === 'console'
		? '网关已就绪。查看运行状态、复制接入地址、按需运维。'
		: '按引导完成部署，拿到可给客户端使用的统一接入地址。';
	shadow.getElementById('modePill').textContent = state.mode === 'console'
		? '控制台模式 · 常态视图' : `引导模式 · 步骤 ${Math.min(state.step + 1, 7)} / 7`;

	shadow.getElementById('main').innerHTML = journeyHTML() + (state.mode === 'console' ? consoleHTML() : stepcardHTML());
	shadow.getElementById('rail').innerHTML = railHTML();
	shadow.getElementById('noteBody').innerHTML = notesHTML();

	const g = state.mode === 'console'
		? { ok: true, msg: '网关运行中 · 健康检查全部通过' } : gateOf(state.step);
	const gate = shadow.getElementById('gate');
	gate.className = 'gate ' + (g.ok ? 'ok' : 'warn');
	gate.innerHTML = `<span class="gd"></span>${g.msg}`;
	const cta = shadow.getElementById('ctaBtn');
	cta.textContent = state.mode === 'console' ? '重新运行引导'
		: (state.step >= 6 ? '进入管理中心 →' : '下一步：' + STEPS[state.step + 1].name + ' →');
	cta.className = 'btn ' + (g.ok ? 'primary' : 'disabled');
	cta.disabled = !g.ok;
	shadow.getElementById('backBtn').style.display = (state.mode === 'console' || state.step === 0) ? 'none' : '';
	shadow.getElementById('secondBtn').style.display = state.mode === 'console' ? 'none' : '';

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
	if (ms) ms.addEventListener('change', () => { state.manualDev = ms.value; });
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
		E('p', {}, '失败会自动回滚，不影响路由器网络与其他服务。'),
		E('div', { 'class': 'right' }, [
			E('button', { 'class': 'btn', 'type': 'button', 'click': () => ui.hideModal() }, '取消'),
			' ',
			E('button', { 'class': 'btn btn-primary', 'type': 'button', 'click': () => { ui.hideModal(); onConfirm(); } }, '确认执行')
		])
	]);
}
function previewAndRun(kind, args, runFn) {
	callPreview(kind, args.dev || '', args.fstype || '', args.mount || '').then(res => {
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
		if (state.storageChoice === 'manual') {
			const dev = state.manualDev;
			if (!dev) { toast('请先选择一块空闲分区'); return; }
			previewAndRun('storage', { dev, fstype: 'f2fs', mount: '/mnt/data' }, token => {
				callStorage(token, dev, 'f2fs', '/mnt/data').then(res => {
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
	} else if (id === 'check') {
		callAccessCheck().then(res => {
			if (!res || !res.success) { toast((res && res.error) || '自检未通过'); return; }
			if (!(res.listen_ok && res.http_ok)) { toast('自检未通过：请确认容器运行、端口未被占用'); return; }
			callAccessDone().then(r => {
				if (!r || !r.success) { toast((r && r.error) || '保存失败'); return; }
				toast('自检通过，交付链接已生成'); state.progress = Math.max(state.progress, 6); setTimeout(refresh, 800);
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
	if (state.step >= 6) { setMode('console'); return; }
	go(Math.min(state.progress, 6));
}
function startDeployOnly() { state.deploying = true; state.deployPct = 6; render(); }

function go(i) { state.step = Math.max(0, Math.min(6, i)); render(); if (E0) E0.scrollIntoView && E0.scrollIntoView({ block: 'start' }); }
function setMode(m, step) { state.mode = m; state.userToggled = true; if (step != null) state.step = step; render(); }

/* ---- 数据加载与 stage 校准 ---- */
function applyStatus(res) {
	if (!res || !res.success) return;
	state.stage = res.stage || state.stage;
	state.error = res.error || '';
	state.dockerInstalled = !!res.docker_installed;
	state.dockerRunning = !!res.docker_running;
	state.dataRoot = res.docker_data_root || '';
	state.dataOnOverlay = !!res.data_on_overlay;
	state.port = res.port || state.port;
	state.image = res.image || state.image;
	state.listen = res.listen_ip || '';
	state.hostname = res.hostname || '';
	state.baseUrl = res.base_url || '';
	state.adminUrl = res.admin_url || '';
	state.hostUrl = res.hostname_url || res.host_url || '';

	const p = progressForStage(state.stage);
	if (p != null) state.progress = Math.max(state.progress, p);
	state.deploying = (state.stage === 'busy');
	if (state.deploying) state.deployPct = deployPctForJob(res.job_stage);
	if (state.stage === 'ready') state.progress = 7;

	state.step = Math.max(0, Math.min(6, state.progress));
	if (state.stage === 'ready' && !state.userToggled) state.mode = 'console';
}
function refreshLite() {
	return L.resolveDefault(callStatus(), {}).then(res => { applyStatus(res); render(); });
}
function refresh() {
	return Promise.all([
		L.resolveDefault(callStatus(), {}),
		L.resolveDefault(callCandidates(), { candidates: [] })
	]).then(data => {
		state.candidates = (data[1] && data[1].candidates) || [];
		state.freeTail = (data[1] && data[1].free_tail) || null;
		// 已选分区若不在新候选里（被挂载/移除），回退到容量最大的候选
		const stillValid = state.manualDev && state.candidates.some(c => c.dev === state.manualDev);
		if (!stillValid) state.manualDev = pickLargestCandidate(state.candidates);
		applyStatus(data[0]);
		render();
		if (state.stage === 'busy') { if (!timer) timer = setInterval(refresh, 2500); }
		else if (timer) { clearInterval(timer); timer = null; }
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
		else if (a === 'rewizard') { setMode('wizard', 0); }
		else if (a === 'recheck') {
			callAccessCheck().then(res => {
				toast(res && res.listen_ok && res.http_ok ? '自检通过：端口监听 / HTTP 200' : '自检未通过');
			}).catch(e => toast(String(e)));
		}
		else if (a === 'reconfig') { setMode('wizard', 4); }
		else if (a === 'openAdmin') { window.open(adminUrl(), '_blank'); }
		else if (a === 'logs') { window.open('/cgi-bin/luci/admin/system/log', '_blank'); }
		else if (a === 'redeploy') { setMode('wizard', 3); }
		else if (a === 'stop') {
			previewAndRun('undeploy', {}, token => {
				callUndeploy(token).then(() => setTimeout(refresh, 1200)).catch(e => toast(String(e)));
			});
		}
	});
	shadow.querySelectorAll('[data-mode]').forEach(b => {
		b.addEventListener('click', () => setMode(b.dataset.mode, b.dataset.mode === 'wizard' ? state.step : null));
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
		refresh().then(() => {
			const n = (state.candidates || []).length;
			const tail = parseInt((state.freeTail || {}).free_gb || '0', 10) || 0;
			let msg;
			if (n) msg = '已重新检测：发现 ' + n + ' 块空闲分区';
			else if (tail > 0) msg = '已重新检测：系统盘尾部有 ' + tail + ' GB 未分配空间可自动使用';
			else msg = '已重新检测：未发现可用空闲空间';
			toast(msg);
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
.chk.ok{color:var(--text)}
.chk.pending{color:var(--text3)}
.chk small{margin-left:auto;color:var(--text3);font-size:11px}
.busybox{margin:16px 0}
.busybar{height:7px;border-radius:7px;background:var(--surface2);overflow:hidden}
.busybar i{display:block;height:100%;width:0;background:linear-gradient(90deg,var(--ember),var(--cyan));border-radius:7px;transition:width .5s}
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
.hcard .sub{font-size:10.5px;color:var(--text3);margin-top:4px;position:relative}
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
.toast{position:sticky;left:50%;bottom:70px;transform:translateX(-50%) translateY(12px);opacity:0;background:var(--surface);border:1px solid var(--cyan);color:var(--text);padding:9px 18px;border-radius:9px;font-size:12.5px;z-index:60;pointer-events:none;transition:.25s;box-shadow:var(--shadow);width:max-content;margin:auto}
.toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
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
			L.resolveDefault(callCandidates(), { candidates: [] })
		]);
	},
	render: function(data) {
		applyStatus(data && data[0]);
		state.candidates = (data && data[1] && data[1].candidates) || [];
		state.freeTail = (data && data[1] && data[1].free_tail) || null;
		if (!state.manualDev) state.manualDev = pickLargestCandidate(state.candidates);
		const host = E('div', { 'class': 'wa-aigw-shell' });
		buildShell(host);
		render();
		if (state.stage === 'busy' && !timer) timer = setInterval(refresh, 2500);
		return host;
	},
	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
