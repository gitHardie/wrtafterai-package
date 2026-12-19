'use strict';
'require view';
'require rpc';
'require ui';

/* ==========================================================================
 * WrtAfterAI 网络调度 · LuCI 视图 v0.1.0
 * 四个 tab：总览·动态流向 / 回溯审计·全链路 / 初始化向导 / 配置·开关与认证
 * 数据一律经 ubus(rpcd ucode)；不直接 fetch :9090，认证不出浏览器。
 * 视觉编码：线宽=吞吐 / 粒子=速率 / 青蓝=已判定 / 余烬橙=异常 / 灰虚线=未知
 * ========================================================================== */

var RPC = {
	status: rpc.declare({ object: 'wrtafterai_netsched', method: 'status' }),
	detect: rpc.declare({ object: 'wrtafterai_netsched', method: 'detect' }),
	flow:   rpc.declare({ object: 'wrtafterai_netsched', method: 'flow_view', params: ['range'] }),
	query:  rpc.declare({ object: 'wrtafterai_netsched', method: 'query', params: ['filters', 'page', 'size'] }),
	ctx:    rpc.declare({ object: 'wrtafterai_netsched', method: 'ai_context', params: ['event_id', 'target'] }),
	get:    rpc.declare({ object: 'wrtafterai_netsched', method: 'config_get' }),
	set:    rpc.declare({ object: 'wrtafterai_netsched', method: 'config_set', params: ['token', 'patch'] }),
	wizard: rpc.declare({ object: 'wrtafterai_netsched', method: 'wizard_apply', params: ['token', 'payload'] })
};

var C = { cyan: '#2DD4FF', ember: '#FF7A29', gray: '#6B7686', ink: '#0B0E14' };
var S = {
	tab: 'overview', status: {}, detect: {}, cfg: {}, flow: null, q: null,
	filters: {}, page: 1, size: 50, range: '1h', timer: null,
	wiz: { step: 1, patch: {}, token: '', mode: 'auto', detect: null },
	banner: '', sel: null
};

var CAPS = [
	['collect', '连接事件采集', '关闭即停采集器，已有日志保留'],
	['dnslog', 'DNS 查询日志', '需写 dhcp logqueries，二次确认后生效'],
	['wifi', '无线客户端识别', '关闭则接入方式标未知'],
	['history', '历史回溯', '分区未 ready 时仅内存环形 24h'],
	['mask', '展示层脱敏', '域名主体与 IP 尾段脱敏，不改落盘原文'],
	['anim', '流向动画', '粒子速度编码速率'],
	['show_unknown', '显示未知路径', '灰虚线表达「判不出」，不假装知道'],
	['ai_write', 'AI 写能力', 'V0.1 未启用写能力']
];

var CHECK_DESC = {
	oc: 'OpenClash 核心运行', api: 'external-controller 可达', wan: 'WAN 接口数量（动态枚举）',
	nlbw: 'nlbwmon 统计', part: '数据分区 ready', wifi: '无线客户端识别',
	ct: 'nf_conntrack', dns: 'dnsmasq logqueries', sniff: 'sniffer / store-fake-ip'
};

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
function mb(n) { n = Number(n) || 0; return n >= 1024 ? (n/1024).toFixed(2)+' GB' : n >= 1 ? n.toFixed(1)+' MB' : (n*1024).toFixed(0)+' KB'; }
function num(n) { return Number(n || 0).toFixed(1); }
function ts(t) { if (!t) return '—'; var d = new Date(Number(t)*1000); return d.toLocaleTimeString('zh-CN', {hour12:false}); }
function pathLabel(e) {
	if (e.path === 'openclash') return 'OpenClash';
	if (e.path === 'direct') return '直连';
	if (e.path === 'wan') return e.egress || '出口未知';
	return '未知';
}
function rowCls(e) { return (e.conf === 'unknown' || e.path === 'unknown') ? 'ns-odd' : (e.path === 'openclash' ? 'ns-warn' : ''); }

function E2(tag, attrs, kids) {
	var e = document.createElement(tag);
	if (attrs) Object.keys(attrs).forEach(function(k){
		if (k === 'class') e.className = attrs[k];
		else if (k === 'style') e.setAttribute('style', attrs[k]);
		else if (k.slice(0,2) === 'on') e.addEventListener(k.slice(2).toLowerCase(), attrs[k]);
		else if (attrs[k] !== null && attrs[k] !== undefined) e.setAttribute(k, attrs[k]);
	});
	(kids || []).forEach(function(k){ if (k == null) return; e.appendChild(typeof k === 'string' ? document.createTextNode(k) : k); });
	return e;
}

function styles() {
	return E2('style', {}, [String.raw`
	.ns-wrap{font-family:var(--font-mono,monospace);color:var(--text-color,#D7DEE8)}
	.ns-tabs{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 14px}
	.ns-tab{background:rgba(45,212,255,.06);border:1px solid rgba(45,212,255,.18);color:#9FB0C4;
		padding:8px 14px;border-radius:5px;cursor:pointer;font-size:12px;letter-spacing:.4px}
	.ns-tab.on{background:rgba(45,212,255,.16);border-color:#2DD4FF;color:#2DD4FF}
	.ns-card{background:rgba(11,14,20,.55);border:1px solid rgba(45,212,255,.14);border-radius:7px;padding:14px;margin-bottom:14px}
	.ns-card h3{margin:0 0 10px;font-size:13px;color:#2DD4FF;letter-spacing:.6px;font-weight:600}
	.ns-hint{color:#7E8CA0;font-size:11px;line-height:1.7}
	.ns-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:9px}
	.ns-metric{border:1px solid rgba(45,212,255,.14);border-radius:5px;padding:10px;background:rgba(45,212,255,.03)}
	.ns-metric b{display:block;font-size:19px;color:#2DD4FF;font-weight:600}
	.ns-metric span{font-size:10px;color:#7E8CA0;letter-spacing:.5px}
	.ns-bar{height:5px;background:rgba(107,118,134,.25);border-radius:3px;overflow:hidden;margin-top:6px}
	.ns-bar i{display:block;height:100%;background:#2DD4FF}
	.ns-svg{width:100%;height:auto;display:block;background:rgba(6,9,14,.5);border-radius:5px}
	.ns-p{fill:#2DD4FF;animation:nsflow 2.4s linear infinite}
	.ns-p.fast{animation-duration:1.1s}
	@keyframes nsflow{0%{opacity:0;offset-distance:0%}20%{opacity:1}100%{opacity:.2;offset-distance:100%}}
	.ns-table{width:100%;border-collapse:collapse;font-size:11px}
	.ns-table th{color:#7E8CA0;text-align:left;padding:6px 8px;border-bottom:1px solid rgba(45,212,255,.2);font-weight:500;white-space:nowrap}
	.ns-table td{padding:6px 8px;border-bottom:1px solid rgba(45,212,255,.07);color:#C3CDDA;white-space:nowrap}
	.ns-table tr.sel td{background:rgba(45,212,255,.1)}
	.ns-table tr.ns-odd td{color:#8B97A8}
	.ns-table tr.ns-warn td:first-child{border-left:2px solid #FF7A29}
	.ns-table tbody tr{cursor:pointer}
	.ns-filters{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px;margin-bottom:12px}
	.ns-filters label{display:block;font-size:10px;color:#7E8CA0;margin-bottom:3px;letter-spacing:.4px}
	.ns-in,select.ns-in{width:100%;background:rgba(11,14,20,.8);border:1px solid rgba(45,212,255,.2);
		color:#D7DEE8;border-radius:4px;padding:6px 8px;font-size:11px;font-family:inherit;box-sizing:border-box}
	.ns-btn{background:rgba(45,212,255,.12);border:1px solid rgba(45,212,255,.4);color:#2DD4FF;
		border-radius:4px;padding:7px 13px;font-size:11px;cursor:pointer;font-family:inherit}
	.ns-btn:hover{background:rgba(45,212,255,.22)}
	.ns-btn.warn{color:#FF7A29;border-color:rgba(255,122,41,.45);background:rgba(255,122,41,.08)}
	.ns-btn:disabled{opacity:.4;cursor:not-allowed}
	.ns-charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;margin-bottom:14px}
	.ns-chart{border:1px solid rgba(45,212,255,.12);border-radius:5px;padding:10px;min-height:140px}
	.ns-chart h4{margin:0 0 8px;font-size:11px;color:#9FB0C4;font-weight:500}
	.ns-hbar{display:flex;align-items:center;gap:6px;font-size:10px;margin:4px 0}
	.ns-hbar .nm{width:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#9FB0C4}
	.ns-hbar .ln{flex:1;height:7px;background:rgba(107,118,134,.18);border-radius:3px;overflow:hidden}
	.ns-hbar .ln i{display:block;height:100%;background:#2DD4FF}
	.ns-hbar .vl{width:58px;text-align:right;color:#2DD4FF}
	.ns-col{display:inline-block;width:9px;margin-right:2px;background:#2DD4FF;vertical-align:bottom;border-radius:1px 1px 0 0}
	.ns-check{display:grid;grid-template-columns:1.4fr .7fr 1.6fr 56px;gap:8px;align-items:center;
		padding:8px 4px;border-bottom:1px solid rgba(45,212,255,.08);font-size:11px}
	.ns-check .src{color:#5C6878;font-size:10px}
	.ns-sw{width:34px;height:18px;border-radius:10px;background:rgba(107,118,134,.35);position:relative;cursor:pointer}
	.ns-sw i{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:8px;background:#8B97A8;transition:.2s}
	.ns-sw.on{background:rgba(45,212,255,.35)} .ns-sw.on i{left:18px;background:#2DD4FF}
	.ns-sw.dis{opacity:.35;cursor:not-allowed}
	.ns-steps{display:flex;gap:6px;margin-bottom:14px;flex-wrap:wrap}
	.ns-step{font-size:10px;color:#7E8CA0;border:1px solid rgba(45,212,255,.14);border-radius:4px;padding:6px 10px}
	.ns-step.on{color:#2DD4FF;border-color:#2DD4FF;background:rgba(45,212,255,.09)}
	.ns-mode{border:1px solid rgba(45,212,255,.18);border-radius:6px;padding:12px;cursor:pointer;background:rgba(45,212,255,.03)}
	.ns-mode.on{border-color:#2DD4FF;background:rgba(45,212,255,.12)}
	.ns-mode b{color:#2DD4FF;font-size:12px} .ns-mode p{color:#8B97A8;font-size:10px;line-height:1.6;margin:6px 0 0}
	.ns-banner{background:rgba(255,122,41,.09);border:1px solid rgba(255,122,41,.32);color:#FF7A29;
		padding:9px 12px;border-radius:5px;font-size:11px;margin-bottom:12px}
	.ns-ev{font-size:10px;color:#9FB0C4;padding:5px 2px;border-bottom:1px solid rgba(45,212,255,.06);
		display:flex;justify-content:space-between;gap:8px}
	.ns-ev .t{color:#5C6878} .ns-ev.warn{color:#FF7A29}
	.ns-detail{border-left:2px solid #2DD4FF;padding:8px 12px;margin-top:10px;background:rgba(45,212,255,.04);font-size:11px;line-height:1.9}
	.ns-pager{display:flex;gap:8px;align-items:center;margin-top:10px;font-size:11px;color:#7E8CA0}
	`]);
}

/* ---------------- 数据 ---------------- */
function refreshStatus() { return Promise.all([RPC.status(), RPC.detect()]).then(function(r){ S.status = r[0] || {}; S.detect = r[1] || {}; }); }
function refreshFlow() { return RPC.flow(S.range).then(function(r){ S.flow = r || {}; if (S.tab === 'overview') paintOverview(); }).catch(function(){}); }
function refreshQuery() {
	return RPC.query(S.filters, S.page, S.size).then(function(r){ S.q = r || {}; if (S.tab === 'audit') paintAudit(); }).catch(function(e){ S.q = { error: String(e) }; if (S.tab === 'audit') paintAudit(); });
}
function refreshCfg() { return RPC.get().then(function(r){ S.cfg = r || {}; if (S.tab === 'config') paintConfig(); }); }

/* ---------------- 骨架 ---------------- */
function shell() {
	var wrap = E2('div', {'class':'ns-wrap'});
	wrap.appendChild(styles());
	var tabs = E2('div', {'class':'ns-tabs'});
	[['overview','总览 · 动态流向'],['audit','回溯审计 · 全链路'],['wizard','初始化向导'],['config','配置 · 开关与认证']].forEach(function(t){
		var b = E2('button', {'class':'ns-tab'+(S.tab===t[0]?' on':''), 'data-tab':t[0]}, [t[1]]);
		b.addEventListener('click', function(){ S.tab = t[0]; Array.prototype.forEach.call(tabs.children, function(x){ x.classList.toggle('on', x.dataset.tab === S.tab); }); paintBody(); });
		tabs.appendChild(b);
	});
	wrap.appendChild(tabs);
	S.bannerEl = E2('div', {}); wrap.appendChild(S.bannerEl);
	S.body = E2('div', {}); wrap.appendChild(S.body);
	S.wrap = wrap;
	return wrap;
}

function paintBody() {
	S.body.innerHTML = '';
	if (S.banner) S.bannerEl.innerHTML = '<div class="ns-banner">' + esc(S.banner) + '</div>';
	else S.bannerEl.innerHTML = '';
	if (S.tab === 'overview') paintOverview();
	else if (S.tab === 'audit') paintAudit();
	else if (S.tab === 'wizard') paintWizard();
	else paintConfig();
	clearInterval(S.timer);
	if (S.tab === 'overview') {
		var sec = Number(S.cfg.refresh || 3);
		S.timer = setInterval(refreshFlow, (sec > 0 ? sec : 3) * 1000);
	}
}

/* ---------------- 总览 ---------------- */
function paintOverview() {
	var f = S.flow || {}, st = S.status || {};
	S.body.innerHTML = '';
	var card = E2('div', {'class':'ns-card'});
	card.appendChild(E2('h3', {}, ['动态流向 · ' + esc(f.mode || st.mode || '—') + ' 模式']));
	var legend = E2('div', {'class':'ns-hint'}, ['线宽=吞吐（对数） / 粒子=速率 / 青蓝=已判定 / 余烬橙=异常或拥塞 / 灰虚线=路径不可判定 · 管理通道（LAN/SSH/LuCI/Tailscale/MCP）不可切断']);
	card.appendChild(legend);
	card.appendChild(flowSVG(f));
	var ai = E2('div', {style:'margin-top:10px;display:flex;gap:8px;flex-wrap:wrap'});
	var b1 = E2('button', {'class':'ns-btn'}, ['让 AI 诊断当前流量']);
	b1.addEventListener('click', function(){ aiEntry('', '', ai); });
	ai.appendChild(b1);
	var sel = E2('select', {'class':'ns-in', style:'width:auto'});
	[['1h','最近 1 小时'],['10min','最近 10 分钟'],['6h','最近 6 小时'],['24h','最近 24 小时'],['7d','最近 7 天']].forEach(function(o){
		var op = E2('option', {value:o[0]}, [o[1]]); if (S.range === o[0]) op.selected = true; sel.appendChild(op);
	});
	sel.addEventListener('change', function(){ S.range = sel.value; refreshFlow(); });
	ai.appendChild(sel);
	card.appendChild(ai);
	S.body.appendChild(card);

	var mc = E2('div', {'class':'ns-card'});
	mc.appendChild(E2('h3', {}, ['实时指标']));
	var g = E2('div', {'class':'ns-grid'});
	(f.metrics || []).forEach(function(m){
		var d = E2('div', {'class':'ns-metric'});
		d.appendChild(E2('b', {}, [m.name.indexOf('占比') >= 0 ? (Number(m.value)*100).toFixed(0)+'%' : (m.name.indexOf('MB')>=0 ? mb(m.value) : String(Math.round(Number(m.value)*10)/10))]));
		d.appendChild(E2('span', {}, [esc(m.name)]));
		d.appendChild(E2('div', {'class':'ns-bar'}, [E2('i', {style:'width:'+Math.min(100, Number(m.value)*2)+'%'+ (m.name.indexOf('未知')>=0 ? ';background:#FF7A29' : '')})]));
		g.appendChild(d);
	});
	mc.appendChild(g);
	var sv = E2('div', {'class':'ns-hint', style:'margin-top:10px'}, ['采集器：' + esc(st.collector || '—') + ' · ' + esc(st.collector_note || '') + ' · 分区：' + esc(st.partition || '—') + ' · WAN 出口 ' + esc(String(st.wan_count || 0)) + ' 个']);
	mc.appendChild(sv);
	S.body.appendChild(mc);

	var ec = E2('div', {'class':'ns-card'});
	ec.appendChild(E2('h3', {}, ['密集事件流']));
	var evs = f.events || [];
	if (!evs.length) ec.appendChild(E2('div', {'class':'ns-hint'}, ['当前无连接事件。采集器启动后，这里会显示真实连接流，不使用装饰数据。']));
	evs.slice().reverse().forEach(function(e){
		var warn = e.path === 'unknown' || e.fake_ip;
		var d = E2('div', {'class':'ns-ev'+(warn?' warn':'')});
		d.appendChild(E2('span', {}, [esc(e.dev || e.dev_ip || '未知设备') + ' → ' + esc(e.host || e.dip || '未知目的') + ' · ' + esc(pathLabel(e))]));
		d.appendChild(E2('span', {'class':'t'}, [ts(e.ts) + ' ' + mb(Number(e.down || 0)/1048576) + (warn ? ' ⚠' : '')]));
		d.addEventListener('click', function(){ S.tab = 'audit'; S.filters = { q: e.host || e.dip || '' }; S.page = 1; paintBody(); refreshQuery(); });
		ec.appendChild(d);
	});
	ec.appendChild(E2('div', {'class':'ns-hint', style:'margin-top:8px'}, [esc(f.note || '捕获率受采集频率限制，不构成完整流量审计')]));
	S.body.appendChild(ec);
}

function flowSVG(f) {
	var W = 980, H = 340;
	var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
	svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
	svg.setAttribute('class', 'ns-svg');
	var nodes = f.nodes || [], links = f.links || [];
	if (!nodes.length) {
		var t = document.createElementNS('http://www.w3.org/2000/svg','text');
		t.setAttribute('x', 20); t.setAttribute('y', 40); t.setAttribute('fill', '#7E8CA0'); t.setAttribute('font-size','12');
		t.textContent = '暂无可判定的流向数据（降级视图）'; svg.appendChild(t); return svg;
	}
	var cols = { device:0, lan:1, path:2, egress:3 };
	var byKind = {};
	nodes.forEach(function(n){ (byKind[n.kind] = byKind[n.kind] || []).push(n); });
	var pos = {};
	Object.keys(byKind).forEach(function(kind){
		var list = byKind[kind], n = list.length, x = 40 + (cols[kind] || 0) * 245;
		list.forEach(function(nd, i){
			pos[nd.id] = { x: x, y: (H / (n + 1)) * (i + 1), w: kind === 'device' ? 130 : 150, h: 34 };
		});
	});
	var defs = document.createElementNS('http://www.w3.org/2000/svg','defs');
	svg.appendChild(defs);
	links.forEach(function(l){
		var a = pos[l.from], b = pos[l.to];
		if (!a || !b) return;
		var x1 = a.x + a.w, y1 = a.y, x2 = b.x, y2 = b.y;
		var path = document.createElementNS('http://www.w3.org/2000/svg','path');
		path.setAttribute('d', 'M'+x1+' '+y1+' C'+(x1+50)+' '+y1+' '+(x2-50)+' '+y2+' '+x2+' '+y2);
		path.setAttribute('fill','none');
		path.setAttribute('stroke', l.color || C.cyan);
		path.setAttribute('stroke-width', String(Math.max(1, Math.min(9, Number(l.width || 1)))));
		path.setAttribute('opacity', l.dash ? '.45' : '.8');
		if (l.dash) path.setAttribute('stroke-dasharray','6 5');
		svg.appendChild(path);
		if (S.cfg.anim !== 0 && !l.dash) {
			var dot = document.createElementNS('http://www.w3.org/2000/svg','circle');
			dot.setAttribute('r','2.4'); dot.setAttribute('fill', l.color || C.cyan);
			var am = document.createElementNS('http://www.w3.org/2000/svg','animateMotion');
			am.setAttribute('dur', (Number(l.rate) > 10 ? '1.1s' : '2.4s'));
			am.setAttribute('repeatCount','indefinite');
			am.setAttribute('path','M'+x1+' '+y1+' C'+(x1+50)+' '+y1+' '+(x2-50)+' '+y2+' '+x2+' '+y2);
			dot.appendChild(am); svg.appendChild(dot);
		}
		var lb = document.createElementNS('http://www.w3.org/2000/svg','text');
		lb.setAttribute('x', String((x1+x2)/2)); lb.setAttribute('y', String((y1+y2)/2 - 5));
		lb.setAttribute('fill','#7E8CA0'); lb.setAttribute('font-size','9');
		lb.textContent = esc(l.label || '') + ' ' + num(l.rate) + 'MB';
		svg.appendChild(lb);
	});
	nodes.forEach(function(nd){
		var p = pos[nd.id], g = document.createElementNS('http://www.w3.org/2000/svg','g');
		var r = document.createElementNS('http://www.w3.org/2000/svg','rect');
		r.setAttribute('x', p.x); r.setAttribute('y', p.y - 17); r.setAttribute('width', p.w); r.setAttribute('height', p.h);
		r.setAttribute('rx','4'); r.setAttribute('fill','rgba(11,14,20,.85)');
		r.setAttribute('stroke', nd.color || C.cyan); r.setAttribute('stroke-opacity','.6');
		g.appendChild(r);
		var t = document.createElementNS('http://www.w3.org/2000/svg','text');
		t.setAttribute('x', p.x + 8); t.setAttribute('y', p.y + 4); t.setAttribute('fill', nd.color || C.cyan);
		t.setAttribute('font-size','10'); t.textContent = esc(nd.label);
		g.appendChild(t);
		g.style.cursor = 'pointer';
		g.addEventListener('click', function(){ aiEntry('', nd.label, null); });
		svg.appendChild(g);
	});
	return svg;
}

function aiEntry(eventID, target, host) {
	var box = host || S.body;
	var out = E2('div', {'class':'ns-detail'});
	out.textContent = '正在打包诊断上下文…';
	box.appendChild(out);
	RPC.ctx(eventID, target).then(function(r){
		out.innerHTML = '<b style="color:#2DD4FF">AI 诊断上下文已就绪</b><br>' +
			'事实：' + (r.observations || []).slice(0,6).map(esc).join(' / ') + '<br>' +
			'证据：' + (r.evidence || []).length + ' 条连接事件 · 模式 ' + esc(r.mode || '') + '<br>' +
			'未知：' + (r.unknowns || []).slice(0,4).map(esc).join(' / ') + '<br>' +
			'<span class="ns-hint">在 WorkBuddy 中用 WrtAfterAI Skill 调用 router.net_diagnose；V0.1 只给建议，不应用任何调控策略。</span>';
	}).catch(function(e){ out.textContent = '上下文获取失败：' + String(e); });
}

/* ---------------- 回溯审计 ---------------- */
function paintAudit() {
	S.body.innerHTML = '';
	var q = S.q || {}, ag = q.aggregates || {};
	var card = E2('div', {'class':'ns-card'});
	card.appendChild(E2('h3', {}, ['筛选 · 10 项维度 + 分页']));
	var box = E2('div', {'class':'ns-filters'});
	function field(label, key, kind, opts) {
		var w = E2('div', {}); w.appendChild(E2('label', {}, [label]));
		var inp;
		if (kind === 'select') {
			inp = E2('select', {'class':'ns-in'});
			opts.forEach(function(o){ var op = E2('option', {value:o[0]}, [o[1]]); if (String(S.filters[key] || '') === o[0]) op.selected = true; inp.appendChild(op); });
		} else { inp = E2('input', {'class':'ns-in', type: kind === 'num' ? 'number' : 'text', value: String(S.filters[key] || '')}); inp.placeholder = opts || ''; }
		inp.addEventListener(kind === 'select' ? 'change' : 'input', function(){ S.filters[key] = inp.value; S.page = 1; refreshQuery(); });
		w.appendChild(inp); box.appendChild(w);
	}
	var devs = [['','全部设备']];
	(q.rows || []).forEach(function(e){ if (e.dev && !devs.some(function(d){return d[0]===e.dev;})) devs.push([e.dev, e.dev]); });
	(S.detect.checks || []).forEach(function(){});
	field('设备', 'dev', 'select', devs);
	var paths = [['','全部路径'],['openclash','OpenClash'],['direct','直连'],['unknown','未知']];
	(S.status.wans || []).forEach(function(w){ paths.push(['wan:' + w.name, '出口 ' + w.name]); });
	field('路径 / 出口', 'path', 'select', paths);
	field('关键字', 'q', 'text', '域名 / IP / 规则 / 出口链');
	field('接入方式', 'link', 'select', [['','全部'],['wifi','WiFi'],['wired','有线'],['unknown','未知']]);
	field('置信度', 'conf', 'select', [['','全部'],['high','high'],['medium','medium'],['low','low'],['unknown','unknown']]);
	field('时间范围', 'since', 'num', 'Unix 秒（起）');
	field('目的端口', 'dp', 'num', '如 443');
	field('最小下行', 'min_down', 'num', 'MB');
	field('排序', 'sort', 'select', [['','时间倒序'],['time_asc','时间正序'],['down_asc','下行升序']]);
	field('只看异常/未知', 'odd', 'select', [['','否'],['1','是']]);
	card.appendChild(box);
	var bar = E2('div', {style:'display:flex;gap:8px;align-items:center;flex-wrap:wrap'});
	var reset = E2('button', {'class':'ns-btn'}, ['重置']);
	reset.addEventListener('click', function(){ S.filters = {}; S.page = 1; paintAudit(); refreshQuery(); });
	bar.appendChild(reset);
	bar.appendChild(E2('span', {'class':'ns-hint'}, ['命中 ' + esc(String(q.total || 0)) + ' 条连接事件 · 表格与三张图共用同一份 query 结果']));
	card.appendChild(bar);
	S.body.appendChild(card);

	var ch = E2('div', {'class':'ns-charts'});
	ch.appendChild(chartTrend(ag.trend || []));
	ch.appendChild(chartBars('设备流量排行', ag.by_dev || []));
	ch.appendChild(chartBars('路径与出口分布', ag.by_path || [], true));
	S.body.appendChild(ch);

	var tc = E2('div', {'class':'ns-card'});
	tc.appendChild(E2('h3', {}, ['连接事件表']));
	var rows = q.rows || [];
	if (q.error) tc.appendChild(E2('div', {'class':'ns-banner'}, [esc(q.error)]));
	if (!rows.length) tc.appendChild(E2('div', {'class':'ns-hint'}, ['当前筛选无数据']));
	else {
		var tb = E2('table', {'class':'ns-table'});
		var hd = E2('tr', {});
		['时间','设备','接入','源端口','域名·SNI','目的 IP:端口','规则','出口链','流量','置信度'].forEach(function(h){ hd.appendChild(E2('th', {}, [h])); });
		tb.appendChild(E2('thead', {}, [hd]));
		var body = E2('tbody', {});
		rows.forEach(function(e, i){
			var tr = E2('tr', {'class':rowCls(e) + (S.sel === i ? ' sel' : '')});
			[ts(e.ts), e.dev || e.dev_ip || '未知', e.link || '未知', e.sp || '—',
			 e.host || '—', (e.dip || '—') + ':' + (e.dp || '—'),
			 (S.q.mode === 'full') ? (e.rule || '—') : '不适用',
			 e.egress || (e.chains || []).join('/') || '—',
			 mb(Number(e.down || 0)/1048576), e.conf || 'unknown'].forEach(function(v){ tr.appendChild(E2('td', {}, [esc(v)])); });
			tr.addEventListener('click', function(){ S.sel = i; paintAudit(); });
			body.appendChild(tr);
		});
		tb.appendChild(body); tc.appendChild(tb);
		var pg = E2('div', {'class':'ns-pager'});
		var prev = E2('button', {'class':'ns-btn'}, ['上一页']); prev.disabled = S.page <= 1;
		prev.addEventListener('click', function(){ S.page--; S.sel = null; refreshQuery(); });
		var next = E2('button', {'class':'ns-btn'}, ['下一页']); next.disabled = !q.has_more;
		next.addEventListener('click', function(){ S.page++; S.sel = null; refreshQuery(); });
		pg.appendChild(prev); pg.appendChild(next);
		pg.appendChild(E2('span', {}, ['第 ' + S.page + ' 页 · 每页 ' + S.size + ' 条']));
		tc.appendChild(pg);
		if (S.sel != null && rows[S.sel]) detail(tc, rows[S.sel]);
	}
	tc.appendChild(E2('div', {'class':'ns-hint', style:'margin-top:8px'}, [esc(q.note || '捕获率受采集频率限制，不构成完整流量审计')]));
	S.body.appendChild(tc);
}

function chartTrend(t) {
	var c = E2('div', {'class':'ns-chart'}); c.appendChild(E2('h4', {}, ['流量时间分布（下行 MB）']));
	if (!t.length) { c.appendChild(E2('div', {'class':'ns-hint'}, ['当前筛选无数据'])); return c; }
	var max = Math.max.apply(null, t.map(function(x){ return x.down_mb; })) || 1;
	var d = E2('div', {style:'display:flex;align-items:flex-end;gap:3px;height:100px'});
	t.slice(-24).forEach(function(x){
		var col = E2('div', {'class':'ns-col', style:'height:'+Math.max(2, x.down_mb/max*96)+'px', title: x.bucket + ' ' + num(x.down_mb) + 'MB'});
		d.appendChild(col);
	});
	c.appendChild(d);
	c.appendChild(E2('div', {'class':'ns-hint'}, [t.length + ' 个时间桶 · ' + esc(t[0].bucket) + ' 起']));
	return c;
}

function chartBars(title, bars, warn) {
	var c = E2('div', {'class':'ns-chart'}); c.appendChild(E2('h4', {}, [title + '（Top N）']));
	if (!bars.length) { c.appendChild(E2('div', {'class':'ns-hint'}, ['当前筛选无数据'])); return c; }
	var max = Math.max.apply(null, bars.map(function(x){ return x.value; })) || 1;
	bars.forEach(function(b){
		var col = (warn && (b.name === '未知' || b.name === '出口未知')) ? '#FF7A29' : '#2DD4FF';
		var r = E2('div', {'class':'ns-hbar'});
		r.appendChild(E2('span', {'class':'nm', title:b.name}, [esc(b.name)]));
		r.appendChild(E2('span', {'class':'ln'}, [E2('i', {style:'width:'+(b.value/max*100)+'%;background:'+col})]));
		r.appendChild(E2('span', {'class':'vl'}, [num(b.value)+'MB']));
		c.appendChild(r);
	});
	return c;
}

function detail(host, e) {
	var d = E2('div', {'class':'ns-detail'});
	var chain = ['设备 ' + esc(e.dev || e.dev_ip || '未知') + '（' + esc(e.link || '未知') + '）',
		'br-lan 入口', '域名 ' + esc(e.host || '未知') + '（来源 ' + esc(e.host_src || 'unknown') + '）',
		'本地 DNS ' + (S.cfg.dnslog == 1 ? 'logqueries 实测' : '补查值，非当时实测'),
		'目的 ' + esc(e.dip || '未知') + ':' + esc(e.dp || '—') + (e.fake_ip ? ' · fake-ip，真实目的地未知' : ''),
		'规则 ' + esc(e.rule || '不适用') + ' / ' + esc(e.rule_payload || ''),
		'出口链 ' + esc(e.egress || (e.chains || []).join(' / ') || '不适用'),
		'时间 ' + ts(e.start || e.ts) + ' → ' + ts(e.end || e.ts) + ' · 上下行 ' + mb(Number(e.up||0)/1048576) + ' / ' + mb(Number(e.down||0)/1048576)];
	d.innerHTML = '<b style="color:#2DD4FF">证据链下钻</b><br>' + chain.join(' → ') +
		'<br><span class="ns-hint">未知项：' + esc((e.unknowns || []).join(' / ') || '无') + ' · 端侧进程名不属于本插件能力范围，可由其他 Skill 配合定位</span>';
	var btn = E2('button', {'class':'ns-btn', style:'margin-top:8px'}, ['让 AI 分析这条链路']);
	btn.addEventListener('click', function(){ aiEntry(e.id, e.host || e.dip || '', d); });
	d.appendChild(E2('br', {})); d.appendChild(btn);
	host.appendChild(d);
}

/* ---------------- 初始化向导 ---------------- */
function paintWizard() {
	S.body.innerHTML = '';
	var card = E2('div', {'class':'ns-card'});
	card.appendChild(E2('h3', {}, ['初始化向导 · 一次配置过程']));
	card.appendChild(E2('div', {'class':'ns-hint'}, ['检测 → 模式判定 → 能力开关 → 参数与认证 → 写入配置。结果落到「配置」页，之后可随时单独调整；可重复执行（覆盖式写入）。']));
	var steps = E2('div', {'class':'ns-steps'});
	['1 环境检测','2 模式判定','3 能力开关','4 参数与认证','5 写入配置'].forEach(function(t,i){
		steps.appendChild(E2('div', {'class':'ns-step'+(S.wiz.step===i+1?' on':'')}, [t]));
	});
	card.appendChild(steps);
	var c = E2('div', {}); card.appendChild(c);
	S.body.appendChild(card);
	var step = S.wiz.step;
	if (step === 1) wizardDetect(c);
	else if (step === 2) wizardMode(c);
	else if (step === 3) wizardCaps(c);
	else if (step === 4) wizardParams(c);
	else wizardApply(c);
	var nav = E2('div', {style:'display:flex;gap:8px;margin-top:12px'});
	var prev = E2('button', {'class':'ns-btn'}, ['上一步']); prev.disabled = step <= 1;
	prev.addEventListener('click', function(){ S.wiz.step--; paintWizard(); });
	var next = E2('button', {'class':'ns-btn'}); next.textContent = step === 4 ? '下一步：汇总' : (step === 5 ? '完成' : '下一步');
	next.addEventListener('click', function(){
		if (step === 5) { S.tab = 'config'; paintBody(); return; }
		S.wiz.step++; paintWizard();
	});
	nav.appendChild(prev); nav.appendChild(next);
	card.appendChild(nav);
}

function wizardDetect(c) {
	var d = S.wiz.detect || S.detect;
	var rd = E2('button', {'class':'ns-btn'}, ['重新检测']);
	rd.addEventListener('click', function(){ RPC.detect().then(function(r){ S.wiz.detect = r; paintWizard(); }); });
	c.appendChild(rd);
	c.appendChild(E2('div', {'class':'ns-hint', style:'margin:8px 0'}, ['逐项探测本机能力；每项标明数据源与影响。WAN 行为动态枚举结果，不提供固定 1↔2 切换。']));
	(d.checks || []).forEach(function(k){
		var r = E2('div', {'class':'ns-check'});
		r.appendChild(E2('div', {}, [esc(CHECK_DESC[k.id] || k.id), E2('div', {'class':'src'}, [esc(k.source || '')])]));
		r.appendChild(E2('div', {style:'color:'+(k.on?'#2DD4FF':'#FF7A29')}, [k.id === 'wan' ? (k.meta || 0) + ' 个 WAN' : (k.on ? '可用' : '未启用')]));
		r.appendChild(E2('div', {'class':'ns-hint'}, [esc(k.impact || '')]));
		r.appendChild(E2('div', {'class':'ns-sw'+(k.on?' on':'')}, [E2('i', {})]));
		c.appendChild(r);
	});
	c.appendChild(E2('div', {'class':'ns-hint', style:'margin-top:8px'}, ['枚举出口：' + ((d.wans || []).map(function(w){ return esc(w.name) + '(' + esc(w.device) + ')'; }).join('、') || '无') + ' · 分区 ' + (d.part_ready ? 'ready' : '未 ready（仅内存 24h）')]));
}

function wizardMode(c) {
	var d = S.wiz.detect || S.detect;
	c.appendChild(E2('div', {'class':'ns-hint', style:'margin-bottom:10px'}, ['推荐模式：' + esc(d.detected_mode || d.mode || '—') + ' · 可强制指定，也可恢复自动判定']));
	var modes = [['auto','自动判定','由检测结果决定，理由逐条回显'],
		['full','完整模式','单 WAN + OpenClash，全链路证据链'],
		['multiwan','多 WAN 简单模式','N 个出口动态枚举，规则链标「不适用」'],
		['minimal','最小模式','仅接口计数，其余标未知']];
	var g = E2('div', {'class':'ns-grid'});
	modes.forEach(function(m){
		var x = E2('div', {'class':'ns-mode'+(S.wiz.mode===m[0]?' on':'')});
		x.appendChild(E2('b', {}, [m[1]])); x.appendChild(E2('p', {}, [m[2]]));
		x.addEventListener('click', function(){ S.wiz.mode = m[0]; S.wiz.patch.mode = m[0]; paintWizard(); });
		g.appendChild(x);
	});
	c.appendChild(g);
	var rs = E2('div', {'class':'ns-detail', style:'margin-top:12px'}, ['判定理由']);
	(d.reasons || []).forEach(function(r){ rs.appendChild(E2('div', {}, ['· ' + esc(r)])); });
	c.appendChild(rs);
}

function wizardCaps(c) {
	CAPS.forEach(function(cap){
		var k = cap[0], dis = k === 'ai_write';
		var r = E2('div', {'class':'ns-check'});
		r.appendChild(E2('div', {}, [esc(cap[1])]));
		r.appendChild(E2('div', {'class':'src'}, [dis ? 'V0.1 禁用' : '可覆盖']));
		r.appendChild(E2('div', {'class':'ns-hint'}, [esc(cap[2])]));
		var sw = E2('div', {'class':'ns-sw'+((S.wiz.patch[k] == null ? (S.cfg[k] == 1) : S.wiz.patch[k] == 1) ? ' on':'')+(dis?' dis':'')}, [E2('i', {})]);
		if (!dis) sw.addEventListener('click', function(){
			var v = S.wiz.patch[k] == null ? (S.cfg[k] == 1 ? 0 : 1) : (S.wiz.patch[k] == 1 ? 0 : 1);
			S.wiz.patch[k] = v; paintWizard();
		});
		r.appendChild(sw); c.appendChild(r);
	});
}

function wizardParams(c) {
	var segs = [['freq','采集频率',[['1','1s'],['2','2s'],['5','5s']]],
		['keep','日志保留',[['24','24h'],['72','3d'],['168','7d']]],
		['refresh','面板刷新',[['1','1s'],['3','3s'],['10','10s']]],
		['gran','时间轴粒度',[['hour','小时'],['10min','10 分钟']]],
		['timeout','API 超时',[['1','1s'],['3','3s'],['5','5s']]],
		['density','信息密度',[['normal','标准'],['compact','紧凑']]]];
	segs.forEach(function(s){
		var w = E2('div', {style:'margin-bottom:10px'}); w.appendChild(E2('label', {'class':'ns-hint'}, [s[1]]));
		var row = E2('div', {style:'display:flex;gap:6px;flex-wrap:wrap'});
		var cur = String(S.wiz.patch[s[0]] != null ? S.wiz.patch[s[0]] : (S.cfg[s[0]] || s[2][0][0]));
		if (s[0] === 'keep' && !(S.wiz.detect || S.detect).part_ready) cur = '24';
		s[2].forEach(function(o){
			var b = E2('button', {'class':'ns-btn'+(cur===o[0]?' on':'')}, [o[1]]);
			if (cur === o[0]) b.style.background = 'rgba(45,212,255,.28)';
			if (s[0] === 'keep' && !(S.wiz.detect || S.detect).part_ready && o[0] !== '24') b.disabled = true;
			b.addEventListener('click', function(){ S.wiz.patch[s[0]] = o[0]; paintWizard(); });
			row.appendChild(b);
		});
		w.appendChild(row); c.appendChild(w);
	});
	var f = E2('div', {'class':'ns-filters'});
	function inp(label, key, val, ph) {
		var w = E2('div', {}); w.appendChild(E2('label', {}, [label]));
		var i = E2('input', {'class':'ns-in', value:String(val == null ? '' : val)}); i.placeholder = ph || '';
		i.addEventListener('input', function(){ S.wiz.patch[key] = i.value; }); w.appendChild(i); f.appendChild(w);
	}
	inp('API 端口', 'port', S.wiz.patch.port != null ? S.wiz.patch.port : (S.cfg.port || 9090));
	inp('日志配额 MB', 'quota_mb', S.wiz.patch.quota_mb != null ? S.wiz.patch.quota_mb : (S.cfg.quota_mb || 512));
	inp('排除设备（空格分隔）', 'exclude_devices', S.wiz.patch.exclude_devices != null ? S.wiz.patch.exclude_devices : (S.cfg.exclude_devices || ''));
	inp('排除域名（空格分隔）', 'exclude_domains', S.wiz.patch.exclude_domains != null ? S.wiz.patch.exclude_domains : (S.cfg.exclude_domains || ''));
	c.appendChild(f);
	c.appendChild(E2('div', {'class':'ns-hint'}, ['凭据默认从 OpenClash UCI 自动读取（不复制、不落盘、不进 DOM/日志）；只读接口白名单硬编码不可编辑：' + esc((S.cfg.api_readonly || []).join(' / '))]));
	c.appendChild(E2('div', {'class':'ns-banner', style:'margin-top:10px'}, ['小团队告知义务：这是全员上网行为日志，用途为排查木马/流氓下载与带宽争用，只存本地不上传，管理员应告知成员。排除规则在采集层生效，已有历史不被追溯删除。']));
}

function wizardApply(c) {
	var d = S.wiz.detect || S.detect;
	c.appendChild(E2('div', {'class':'ns-detail'}, [
		'模式：' + esc(S.wiz.mode) + '（检测推荐 ' + esc(d.detected_mode || d.mode || '—') + '）',
		'分区：' + (d.part_ready ? 'ready，允许 7 天日志落盘' : '未 ready，仅内存环形 24h，禁止写 overlay'),
		'写入字段：' + Object.keys(S.wiz.patch).length + ' 项',
		'写入后：置 wizard_done=1 与 wizard_at，采集器下一轮热生效，结果同步到配置页'].join('<br>')));
	var btn = E2('button', {'class':'ns-btn', style:'margin-top:12px'}, ['写入配置并打开配置页']);
	var out = E2('div', {'class':'ns-hint', style:'margin-top:8px'}); c.appendChild(btn); c.appendChild(out);
	btn.addEventListener('click', function(){
		var payload = { patch: S.wiz.patch };
		RPC.wizard(S.wiz.token, payload).then(function(r){
			if (r && r.need_confirm) {
				S.wiz.token = r.confirm_token;
				out.textContent = '已生成确认令牌，再次点击完成写入（5 分钟内有效）：' + (r.preview ? Object.keys(r.preview).length + ' 项待写' : '');
				btn.textContent = '确认写入配置';
				return;
			}
			if (r && r.success) {
				S.banner = '向导已于 ' + new Date().toLocaleTimeString('zh-CN',{hour12:false}) + ' 写入配置（' + S.wiz.mode + ' 模式）';
				S.wiz.token = '';
				refreshCfg().then(function(){ S.tab = 'config'; paintBody(); });
			} else out.textContent = '写入失败：' + esc((r && r.error) || '未知错误');
		}).catch(function(e){ out.textContent = '写入失败：' + String(e); });
	});
}

/* ---------------- 配置 ---------------- */
function paintConfig() {
	S.body.innerHTML = '';
	var c = E2('div', {'class':'ns-card'});
	c.appendChild(E2('h3', {}, ['配置 · 开关与认证']));
	c.appendChild(E2('div', {'class':'ns-hint'}, ['向导结果落在此页；之后可随时单独调整。写入前会生成确认令牌，需二次确认。']));
	var st = E2('div', {'class':'ns-detail'}, ['模式 ' + esc(S.cfg.mode || 'auto') + '（检测 ' + esc(S.cfg.detected_mode || '—') + '） · 采集器 ' + esc(S.status.collector || '—') + ' · 分区 ' + esc(S.status.partition || '—') + ' · 出口 ' + esc(String(S.status.wan_count || 0)) + ' 个 · 版本 ' + esc(S.cfg.version || '')]);
	c.appendChild(st);
	var segs = [['freq','采集频率',[['1','1s'],['2','2s'],['5','5s']]],
		['keep','日志保留',[['24','24h'],['72','3d'],['168','7d']]],
		['refresh','面板刷新',[['1','1s'],['3','3s'],['10','10s']]],
		['gran','时间轴粒度',[['hour','小时'],['10min','10 分钟']]],
		['timeout','API 超时',[['1','1s'],['3','3s'],['5','5s']]],
		['density','信息密度',[['normal','标准'],['compact','紧凑']]]];
	S.patch = S.patch || {};
	segs.forEach(function(s){
		var w = E2('div', {style:'margin-bottom:9px'}); w.appendChild(E2('label', {'class':'ns-hint'}, [s[1]]));
		var row = E2('div', {style:'display:flex;gap:6px;flex-wrap:wrap'});
		var cur = String(S.patch[s[0]] != null ? S.patch[s[0]] : (S.cfg[s[0]] || s[2][0][0]));
		s[2].forEach(function(o){
			var b = E2('button', {'class':'ns-btn'}, [o[1]]);
			if (cur === o[0]) b.style.background = 'rgba(45,212,255,.28)';
			b.addEventListener('click', function(){ S.patch[s[0]] = o[0]; paintConfig(); });
			row.appendChild(b);
		});
		w.appendChild(row); c.appendChild(w);
	});
	var f = E2('div', {'class':'ns-filters'});
	function inp(label, key, ph) {
		var w = E2('div', {}); w.appendChild(E2('label', {}, [label]));
		var i = E2('input', {'class':'ns-in', value:String(S.patch[key] != null ? S.patch[key] : (S.cfg[key] || ''))}); i.placeholder = ph || '';
		i.addEventListener('input', function(){ S.patch[key] = i.value; }); w.appendChild(i); f.appendChild(w);
	}
	inp('API 端口', 'port'); inp('日志配额 MB', 'quota_mb');
	inp('排除设备', 'exclude_devices'); inp('排除域名', 'exclude_domains');
	var wmode = E2('div', {}); wmode.appendChild(E2('label', {}, ['运行模式']));
	var sm = E2('select', {'class':'ns-in'});
	[['auto','自动判定'],['full','完整模式'],['multiwan','多 WAN 简单模式'],['minimal','最小模式']].forEach(function(o){
		var op = E2('option', {value:o[0]}, [o[1]]); if ((S.patch.mode || S.cfg.mode) === o[0]) op.selected = true; sm.appendChild(op);
	});
	sm.addEventListener('change', function(){ S.patch.mode = sm.value; }); wmode.appendChild(sm); f.appendChild(wmode);
	var wsec = E2('div', {}); wsec.appendChild(E2('label', {}, ['凭据模式']));
	var ss = E2('select', {'class':'ns-in'});
	[['auto','自动读取 OpenClash UCI'],['manual','手动（写 600 权限文件）']].forEach(function(o){
		var op = E2('option', {value:o[0]}, [o[1]]); if ((S.patch.secret_mode || S.cfg.secret_mode) === o[0]) op.selected = true; ss.appendChild(op);
	});
	ss.addEventListener('change', function(){ S.patch.secret_mode = ss.value; paintConfig(); }); wsec.appendChild(ss); f.appendChild(wsec);
	if ((S.patch.secret_mode || S.cfg.secret_mode) === 'manual') {
		var wsk = E2('div', {}); wsk.appendChild(E2('label', {}, ['API 凭据（manual）']));
		var isk = E2('input', {'class':'ns-in', type:'password', value:String(S.patch.secret || '')});
		isk.placeholder = '仅写入 600 权限文件';
		isk.addEventListener('input', function(){ S.patch.secret = isk.value; });
		wsk.appendChild(isk); f.appendChild(wsk);
	}
	c.appendChild(f);
	c.appendChild(E2('div', {'class':'ns-hint'}, ['凭据：' + (S.cfg.secret_set ? '已自动读取（明文不进 UCI 副本 / DOM / 日志）' : '未读取到') + ' · 只读白名单：' + esc((S.cfg.api_readonly || []).join(' / '))]));

	var caps = E2('div', {style:'margin-top:12px'});
	CAPS.forEach(function(cap){
		var k = cap[0], dis = k === 'ai_write';
		var r = E2('div', {'class':'ns-check'});
		r.appendChild(E2('div', {}, [esc(cap[1])]));
		r.appendChild(E2('div', {'class':'src'}, [dis ? 'V0.1 禁用' : '开关']));
		r.appendChild(E2('div', {'class':'ns-hint'}, [esc(cap[2])]));
		var on = S.patch[k] != null ? S.patch[k] == 1 : S.cfg[k] == 1;
		var sw = E2('div', {'class':'ns-sw'+(on?' on':'')+(dis?' dis':'')}, [E2('i', {})]);
		if (!dis) sw.addEventListener('click', function(){ S.patch[k] = on ? 0 : 1; paintConfig(); });
		r.appendChild(sw); caps.appendChild(r);
	});
	c.appendChild(caps);
	c.appendChild(E2('div', {'class':'ns-banner', style:'margin-top:10px'}, ['V0.1 未启用写能力：write / ai_write 恒为 0 且灰显。全员上网行为日志，只存本地不上传；管理员应告知成员。']));
	var save = E2('button', {'class':'ns-btn', style:'margin-top:12px'}, ['应用配置']);
	var out = E2('div', {'class':'ns-hint', style:'margin-top:8px'});
	S.cfgToken = S.cfgToken || '';
	save.addEventListener('click', function(){
		RPC.set(S.cfgToken, S.patch).then(function(r){
			if (r && r.need_confirm) {
				S.cfgToken = r.confirm_token;
				out.textContent = '已生成确认令牌，再次点击完成写入（5 分钟内有效）：' + (r.preview ? Object.keys(r.preview).length + ' 项待写' : '');
				save.textContent = '确认应用配置'; return;
			}
			if (r && r.success) {
				S.cfgToken = ''; S.patch = {};
				out.textContent = '已应用 ' + (r.applied || 0) + ' 项配置；采集器下一轮热生效。';
				refreshCfg(); refreshStatus();
			} else out.textContent = '失败：' + esc((r && r.error) || '未知错误');
		}).catch(function(e){ out.textContent = '失败：' + String(e); });
	});
	c.appendChild(save); c.appendChild(out);
	S.body.appendChild(c);
}

/* ---------------- 入口 ---------------- */
return view.extend({
	load: function() {
		return Promise.all([
			RPC.status().catch(function(e){ return { error: String(e) }; }),
			RPC.detect().catch(function(e){ return { error: String(e) }; }),
			RPC.get().catch(function(e){ return { error: String(e) }; }),
			RPC.flow(S.range).catch(function(e){ return { error: String(e) }; })
		]);
	},
	render: function(data) {
		S.status = data[0] || {}; S.detect = data[1] || {}; S.cfg = data[2] || {}; S.flow = data[3] || {};
		var root = shell();
		paintBody();
		if (S.cfg.wizard_done == 1) {
			S.banner = '向导已于 ' + esc(S.cfg.wizard_at || '此前') + ' 写入配置';
			paintBody();
		}
		return root;
	}
});
