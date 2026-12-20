'use strict';
'require view';
'require rpc';
'require ui';

/* ==========================================================================
 * WrtAfterAI 网络调度 · LuCI 视图 v0.1.10
 * tab：总览 / 回溯审计 / 初始化向导（完成后收起） / 设置；页面所有数据经 ubus
 * 数据一律经 ubus(rpcd ucode)；不直接 fetch :9090，认证不出浏览器。
 * 视觉编码：线宽=吞吐 / 粒子=速率 / 青蓝=已判定 / 余烬橙=异常 / 灰虚线=未知
 * v0.1.2：首屏骨架立即出，数据与能力检测全部后台并行；总览按设计稿重排；
 *         节点带流量与筛选键、最多 10 个客户端；禁用 LuCI 框架的「保存并应用」条。
 * v0.1.5：修向导第 5 步 E2 字符串 kids 抛异常（整页空白、无法写入 wizard_done）；
 *         写入成功后打勾 / 收起向导入口 / 更新 banner / 自动进总览；重跑向导可再开入口。
 * ========================================================================== */

var RPC = {
	status: rpc.declare({ object: 'wrtafterai_netsched', method: 'status' }),
	detect: rpc.declare({ object: 'wrtafterai_netsched', method: 'detect', params: ['fresh'] }),
	flow:   rpc.declare({ object: 'wrtafterai_netsched', method: 'flow_view', params: ['range'] }),
	query:  rpc.declare({ object: 'wrtafterai_netsched', method: 'query', params: ['filters', 'page', 'size'] }),
	ctx:    rpc.declare({ object: 'wrtafterai_netsched', method: 'ai_context', params: ['event_id', 'target'] }),
	get:    rpc.declare({ object: 'wrtafterai_netsched', method: 'config_get' }),
	set:    rpc.declare({ object: 'wrtafterai_netsched', method: 'config_set', params: ['token', 'patch'] }),
	wizard: rpc.declare({ object: 'wrtafterai_netsched', method: 'wizard_apply', params: ['token', 'payload'] }),
	ipls:   rpc.declare({ object: 'wrtafterai_netsched', method: 'ip_limit_status' }),
	iplp:   rpc.declare({ object: 'wrtafterai_netsched', method: 'ip_limit_preview', params: ['ip','up_mbps','down_mbps','mode','ttl'] }),
	ipl_a:  rpc.declare({ object: 'wrtafterai_netsched', method: 'ip_limit_apply', params: ['ip','up_mbps','down_mbps','mode','ttl','token'] }),
	ipl_r:  rpc.declare({ object: 'wrtafterai_netsched', method: 'ip_limit_revoke', params: ['ip','token'] }),
	qsts:   rpc.declare({ object: 'wrtafterai_netsched', method: 'qos_status' }),
	qstp:   rpc.declare({ object: 'wrtafterai_netsched', method: 'qos_preview', params: ['interface','up_mbps','down_mbps'] }),
	qsta:   rpc.declare({ object: 'wrtafterai_netsched', method: 'qos_apply', params: ['interface','up_mbps','down_mbps','token'] }),
	qstr:   rpc.declare({ object: 'wrtafterai_netsched', method: 'qos_rollback', params: ['backup','token'] })
};

var C = { cyan: '#2DD4FF', ember: '#FF7A29', gray: '#6B7686', ink: '#0B0E14' };
var MAX_DEV_NODES = 10;
var S = {
	tab: 'overview', status: {}, detect: {}, cfg: {}, flow: null, q: null,
	filters: {}, page: 1, size: 50, range: '1h', timer: null,
	ready: { cfg: false, status: false, detect: false, flow: false, query: false },
	inflight: { detect: false, query: false, flow: false },
	wiz: { step: 1, patch: {}, token: '', mode: 'auto', detect: null, done: false, rerun: false },
	banner: '', sel: null, loadMsg: '',
	focusSec: 5, focusDev: '', lockDev: '', flowHost: null, focusText: null,
	// AI 诊断上下文存在状态里：总览每 refresh 秒重绘整页，结果区按状态重建，不再一闪而过。
	ai: { state: 'idle', data: null, prompt: '', eventID: '', target: '', err: '', copy: '' },
	// 流量调度（V0.2.1）：按 IP 限流的策略列表与两阶段确认状态。
	tc: { rules: [], ready: false, err: '', ip: '', up: 20, down: 50, mode: 'temp', ttl: 1800,
	      token: '', msg: '', sel: '',
	      // 全局整形：status 回显 + 表单 + 一次点击静默两阶段写入
	      qos: { on: false, iface: '', up: 300, down: 1000, source: 'none', available: [],
	             token: '', msg: '', msgErr: false } }
};

var CAPS = [
	['collect', '连接事件采集', '关闭即停采集器，已有日志保留'],
	['dnslog', 'DNS 查询日志', '需写 dhcp logqueries，二次确认后生效'],
	['wifi', '无线客户端识别', '关闭则接入方式标未知'],
	['history', '历史回溯', '分区未 ready 时仅内存环形 24h'],
	['mask', '展示层脱敏', '域名主体与 IP 尾段脱敏，不改落盘原文'],
	['anim', '流向动画', '粒子速度编码速率'],
	['show_unknown', '显示未知路径', '灰虚线表达「判不出」，不假装知道'],
	['enabled', '插件总开关', '关闭即停采集与面板数据读取'],
	['oc', 'OpenClash 集成', '读取 UCI 与只读 API 的规则链上下文'],
	['multiwan', '出口路径统计', 'multiwan 模式下是否按 ip rule / 路由表实测出口；关则出口标未知（与 WAN 个数无关）']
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
function fmtAt(v) {
	if (!v) return '此前';
	var d = new Date(v);
	return isNaN(d.getTime()) ? String(v) : d.toLocaleString('zh-CN', {hour12:false});
}
function wizardDone() {
	var v = S.cfg.wizard_done;
	return v === true || v === 1 || v === '1';
}

function E2(tag, attrs, kids) {
	var e = document.createElement(tag);
	if (attrs) Object.keys(attrs).forEach(function(k){
		if (k === 'class') e.className = attrs[k];
		else if (k === 'style') e.setAttribute('style', attrs[k]);
		else if (k.slice(0,2) === 'on') e.addEventListener(k.slice(2).toLowerCase(), attrs[k]);
		else if (attrs[k] !== null && attrs[k] !== undefined) e.setAttribute(k, attrs[k]);
	});
	var kk = kids == null ? [] : (Array.isArray(kids) ? kids : [document.createTextNode(String(kids))]);
	kk.forEach(function(k){ if (k == null) return; e.appendChild(typeof k === 'string' || typeof k === 'number' ? document.createTextNode(String(k)) : k); });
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
	.ns-tag{float:right;font-size:10px;color:#8ED9C0;letter-spacing:.3px;font-weight:400}
	.ns-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:9px}
	.ns-metric{border:1px solid rgba(45,212,255,.14);border-radius:5px;padding:10px;background:rgba(45,212,255,.03)}
	.ns-metric b{display:block;font-size:19px;color:#2DD4FF;font-weight:600}
	.ns-metric span{font-size:10px;color:#7E8CA0;letter-spacing:.5px}
	.ns-bar{height:5px;background:rgba(107,118,134,.25);border-radius:3px;overflow:hidden;margin-top:6px}
	.ns-bar i{display:block;height:100%;background:#2DD4FF}
	.ns-main{display:grid;grid-template-columns:minmax(0,2.45fr) minmax(250px,.85fr);gap:14px;align-items:start}
	@media(max-width:1100px){.ns-main{grid-template-columns:1fr}}
	.ns-main .ns-card{margin-bottom:0}
	.ns-svg{width:100%;height:auto;max-height:520px;display:block;background:rgba(6,9,14,.5);border-radius:5px}
	.ns-p{fill:#2DD4FF;animation:nsflow 2.4s linear infinite}
	.ns-p.fast{animation-duration:1.1s}
	@keyframes nsflow{0%{opacity:0;offset-distance:0%}20%{opacity:1}100%{opacity:.2;offset-distance:100%}}
	.ns-legend{display:flex;flex-wrap:wrap;gap:12px;margin-top:9px;font-size:10px;color:#7E8CA0}
	.ns-legend i{display:inline-block;width:14px;height:3px;vertical-align:middle;margin-right:4px;background:#2DD4FF}
	.ns-legend i.e{background:#FF7A29} .ns-legend i.g{background:#6B7686;height:0;border-top:2px dashed #6B7686}
	.ns-focus{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:10px;
		border-top:1px solid rgba(45,212,255,.12);padding-top:9px;font-size:11px;color:#9FB0C4;line-height:1.8}
	.ns-focus .ft{flex:1;min-width:260px}
	.ns-focus .on{color:#2DD4FF}
	.ns-ai-bar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:14px;
		background:rgba(45,212,255,.05);border:1px solid rgba(45,212,255,.18);border-radius:6px;padding:10px 12px}
	.ns-ai-bar .txt{flex:1;min-width:220px;font-size:11px;color:#9FB0C4;line-height:1.6}
	.ns-ai-bar .txt b{color:#2DD4FF}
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
	.ns-btn.primary{background:#2DD4FF;border-color:#2DD4FF;color:#06202B;font-weight:600;padding:9px 18px}
	.ns-btn.primary:hover{background:#7BE3FF}
	.ns-charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px;margin-bottom:14px}
	.ns-chart{border:1px solid rgba(45,212,255,.12);border-radius:5px;padding:10px;min-height:140px}
	.ns-chart h4{margin:0 0 8px;font-size:11px;color:#9FB0C4;font-weight:500}
	.ns-hbar{display:flex;align-items:center;gap:6px;font-size:10px;margin:4px 0}
	.ns-hbar .nm{width:96px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#9FB0C4}
	.ns-hbar .ln{flex:1;height:7px;background:rgba(107,118,134,.18);border-radius:3px;overflow:hidden}
	.ns-hbar .ln i{display:block;height:100%;background:#2DD4FF}
	.ns-hbar .vl{width:58px;text-align:right;color:#2DD4FF}
	.ns-col{display:inline-block;width:9px;margin-right:2px;background:#2DD4FF;vertical-align:bottom;border-radius:1px 1px 0 0}
	.ns-note{color:#8B97A8;font-size:11px;line-height:1.6;padding:2px 0 10px}
	.ns-note.err{color:#FF7A29}
	.ns-cfg-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(680px,1fr));gap:14px;align-items:stretch}
	@media(max-width:720px){.ns-cfg-grid{grid-template-columns:1fr}}
	.ns-cfg-grid > .ns-card{margin-bottom:0;max-width:760px;background:rgba(11,14,20,.72);
		border-color:rgba(45,212,255,.2);display:flex;flex-direction:column}
	.ns-pane{flex:1;background:rgba(45,212,255,.03);border:1px solid rgba(45,212,255,.09);
		border-radius:5px;padding:11px 12px;min-width:0}
	.ns-card h4{margin:0 0 12px;font-size:12px;color:#2DD4FF;letter-spacing:.6px;font-weight:600;
		display:flex;align-items:center;gap:8px}
	.ns-card h4:after{content:'';flex:1;height:1px;background:rgba(45,212,255,.14)}
	.ns-split{display:grid;grid-template-columns:repeat(auto-fit,minmax(270px,1fr));gap:16px;flex:1;align-items:stretch}
	.ns-segs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
	.ns-seg label{display:block;font-size:10px;color:#7E8CA0;margin-bottom:5px;letter-spacing:.4px}
	.ns-seg .row{display:flex;gap:5px;flex-wrap:wrap}
	.ns-seg .ns-btn{padding:6px 10px;font-size:10px;border-radius:3px}
	.ns-seg .ns-btn.on{background:rgba(45,212,255,.28);border-color:#2DD4FF}
	.ns-card.cfg .ns-filters{grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin:0}
	.ns-card.cfg .ns-filters label{margin-bottom:5px}
	.ns-card.cfg .ns-in{padding:7px 8px}
	.ns-caps{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 20px}
	.ns-cap{display:flex;gap:10px;align-items:flex-start;padding:11px 2px;border-bottom:1px solid rgba(45,212,255,.08)}
	.ns-cap .tx{flex:1;min-width:0}
	.ns-cap .nm{font-size:11px;color:#C3CDDA;line-height:1.5}
	.ns-cap .ds{font-size:10px;color:#6B7686;line-height:1.6;margin-top:3px}
	.ns-cap .tag{font-size:9px;color:#5C6878;white-space:nowrap;align-self:center}
	.ns-cap .ns-sw{margin-top:2px;flex:none}
	.ns-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:14px}
	.ns-actions .msg{flex:1;min-width:190px;margin-top:0}
	.ns-card.cfg .ns-detail{margin-top:6px;padding:6px 10px;line-height:1.6}
	.ns-cfg-foot{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:14px;
		background:rgba(45,212,255,.045);border:1px solid rgba(45,212,255,.16);border-radius:6px;padding:12px 14px}
	.ns-cfg-foot .msg{text-align:right}
	.ns-cfg-foot .ns-foot-note{flex-basis:100%;margin-top:4px}
	.ns-foot-note{color:#6B7686;font-size:10px;line-height:1.7;margin-top:10px}
	.ns-check{display:grid;grid-template-columns:1.4fr .7fr 1.6fr 56px;gap:8px;align-items:center;
		padding:8px 4px;border-bottom:1px solid rgba(45,212,255,.08);font-size:11px}
	.ns-check .src{color:#5C6878;font-size:10px}
	.ns-sw{width:34px;height:18px;border-radius:10px;background:rgba(107,118,134,.35);position:relative;cursor:pointer}
	.ns-sw i{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:8px;background:#8B97A8;transition:.2s}
	.ns-sw.on{background:rgba(45,212,255,.35)} .ns-sw.on i{left:18px;background:#2DD4FF}
	.ns-sw.dis{opacity:.35;cursor:not-allowed}
	.ns-steps{display:flex;gap:6px;margin-bottom:10px;flex-wrap:wrap}
	.ns-step{font-size:10px;color:#7E8CA0;border:1px solid rgba(45,212,255,.14);border-radius:4px;padding:6px 10px;cursor:pointer}
	.ns-step:hover{border-color:rgba(45,212,255,.55);color:#C3CDDA}
	.ns-step.done{color:#8ED9C0;border-color:rgba(142,217,192,.35)}
	.ns-step.on{color:#2DD4FF;border-color:#2DD4FF;background:rgba(45,212,255,.09);font-weight:600}
	.ns-guide{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;
		background:rgba(45,212,255,.05);border:1px solid rgba(45,212,255,.18);border-radius:5px;
		padding:8px 12px;margin-bottom:12px;font-size:11px;color:#9FB0C4}
	.ns-guide b{color:#2DD4FF}
	.ns-nav{position:sticky;bottom:0;display:flex;gap:8px;align-items:center;justify-content:space-between;
		background:rgba(11,14,20,.96);border-top:1px solid rgba(45,212,255,.18);
		padding:10px 12px;margin:14px -14px -14px;border-radius:0 0 7px 7px}
	.ns-nav .ns-nav-tip{font-size:10px;color:#7E8CA0}
	.ns-mode{border:1px solid rgba(45,212,255,.18);border-radius:6px;padding:12px;cursor:pointer;background:rgba(45,212,255,.03)}
	.ns-mode.on{border-color:#2DD4FF;background:rgba(45,212,255,.12)}
	.ns-mode b{color:#2DD4FF;font-size:12px} .ns-mode p{color:#8B97A8;font-size:10px;line-height:1.6;margin:6px 0 0}
	.ns-banner{background:rgba(255,122,41,.09);border:1px solid rgba(255,122,41,.32);color:#FF7A29;
		padding:9px 12px;border-radius:5px;font-size:11px;margin-bottom:12px}
	.ns-ev{font-size:10px;color:#9FB0C4;padding:5px 2px;border-bottom:1px solid rgba(45,212,255,.06);
		display:flex;justify-content:space-between;gap:8px;cursor:pointer}
	.ns-ev:hover{background:rgba(45,212,255,.06)}
	.ns-ev .t{color:#5C6878} .ns-ev.warn{color:#FF7A29}
	.ns-detail{border-left:2px solid #2DD4FF;padding:8px 12px;margin-top:10px;background:rgba(45,212,255,.04);font-size:11px;line-height:1.9}
	.ns-pager{display:flex;gap:8px;align-items:center;margin-top:10px;font-size:11px;color:#7E8CA0}
	.ns-skel{height:9px;border-radius:3px;background:linear-gradient(90deg,rgba(45,212,255,.08),rgba(45,212,255,.2),rgba(45,212,255,.08));
		background-size:200% 100%;animation:nsskel 1.4s ease-in-out infinite}
	@keyframes nsskel{0%{background-position:200% 0}100%{background-position:-200% 0}}
	.ns-boot-note{display:flex;align-items:center;gap:8px;font-size:11px;color:#8ED9C0;margin-top:10px}
	.ns-boot-lead{font-size:13px;color:#D7DEE8;line-height:1.8;margin-bottom:10px}
	.ns-boot-row{display:flex;align-items:center;gap:10px;padding:8px 10px;border:1px solid rgba(45,212,255,.14);
		border-radius:5px;margin-bottom:7px;font-size:11px}
	.ns-boot-row b{color:#2DD4FF;min-width:110px;font-weight:600}
	.ns-boot-dot{width:9px;height:9px;border:2px solid rgba(45,212,255,.3);border-radius:50%}
	.ns-boot-cta{background:rgba(45,212,255,.07);border:1px solid rgba(45,212,255,.28);border-radius:5px;
		padding:10px 12px;margin-top:12px;font-size:11px;color:#9FB0C4;line-height:1.9}
	.ns-boot-cta b{color:#2DD4FF}
	.ns-wait{display:flex;align-items:center;gap:10px;flex-wrap:wrap;background:rgba(45,212,255,.07);
		border:1px solid rgba(45,212,255,.3);border-radius:5px;padding:12px;margin:8px 0 10px}
	.ns-wait b{color:#2DD4FF;font-size:13px}
	.ns-wait .ns-hint{flex-basis:100%}
	.ns-spin{width:9px;height:9px;border:2px solid rgba(45,212,255,.25);border-top-color:#2DD4FF;border-radius:50%;animation:nsrot .8s linear infinite}
	@keyframes nsrot{to{transform:rotate(360deg)}}
	/* 流量调度 V0.2.1 */
	.ns-tc-eng{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:9px}
	.ns-tc-metric{border:1px solid rgba(45,212,255,.14);border-radius:5px;padding:10px;background:rgba(45,212,255,.03)}
	.ns-tc-metric .k{font-size:10px;color:#7E8CA0;letter-spacing:.4px}
	.ns-tc-metric .v{font-size:14px;color:#2DD4FF;font-weight:600;margin-top:3px}
	.ns-tc-metric .v.ok{color:#8ED9C0} .ns-tc-metric .v.warn{color:#FF7A29}
	.ns-tc-metric .s{font-size:9px;color:#5C6878;margin-top:2px}
	.ns-tc-main{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);gap:14px;align-items:start}
	@media(max-width:1000px){.ns-tc-main{grid-template-columns:1fr}}
	.ns-tc-scope-line{border-bottom:1px dashed rgba(45,212,255,.18);padding-bottom:9px;margin:-2px 0 12px;font-size:10px;line-height:1.75;color:#7E8CA0}
	.ns-tc-scope-line b{color:#9FB0C4}
	.ns-tc-op{display:inline-flex;gap:5px}
	.ns-tc-fld{margin-bottom:11px}
	.ns-tc-fld label{display:block;font-size:10px;color:#7E8CA0;margin-bottom:4px;letter-spacing:.4px}
	/* 上下行合并一行；设备卡固定高度，让左列有稳定下限，表格区内部滚动。 */
	.ns-tc-fld-row{display:grid;grid-template-columns:1fr 1fr;gap:10px}
	.ns-tc-devcard{display:flex;flex-direction:column;height:340px}
	.ns-tc-tbl-wrap{flex:1;min-height:0;overflow:auto}
	.ns-tc-unit{display:flex;align-items:center;gap:7px}
	.ns-tc-unit .ns-in{flex:1}
	.ns-tc-unit span{font-size:10px;color:#7E8CA0}
	.ns-tc-seg{display:flex;gap:5px;flex-wrap:wrap}
	.ns-tc-seg button{background:rgba(45,212,255,.06);border:1px solid rgba(45,212,255,.18);color:#9FB0C4;
		border-radius:4px;padding:6px 10px;font-size:11px;cursor:pointer;font-family:inherit}
	.ns-tc-seg button.on{background:rgba(45,212,255,.22);border-color:#2DD4FF;color:#2DD4FF;font-weight:600}
	.ns-tc-scope{border-left:2px solid #2DD4FF;background:rgba(45,212,255,.04);padding:9px 11px;font-size:11px;line-height:1.8;color:#9FB0C4}
	.ns-tc-scope b{color:#2DD4FF} .ns-tc-scope .warn{color:#FF7A29}
	.ns-tc-prev{border:1px dashed rgba(45,212,255,.3);border-radius:5px;padding:10px 11px;background:rgba(45,212,255,.03);
		font-size:11px;color:#9FB0C4;line-height:1.85;min-height:88px;white-space:pre-line}
	.ns-tc-prev .k{color:#7E8CA0} .ns-tc-prev .v{color:#2DD4FF} .ns-tc-prev b{color:#8ED9C0}
	.ns-tc-row:hover{background:rgba(45,212,255,.06)}
	.ns-tc-row.sel{background:rgba(45,212,255,.13);box-shadow:inset 2px 0 0 #2DD4FF}
	.ns-tc-actions{display:flex;gap:8px;flex-wrap:wrap;margin:4px 0 2px}
	.ns-tag.on{color:#8ED9C0;border-color:rgba(142,217,192,.45);background:rgba(142,217,192,.08)}
	.ns-tc-policy{display:flex;align-items:center;gap:10px;border:1px solid rgba(45,212,255,.3);border-radius:6px;
		padding:10px 12px;background:rgba(45,212,255,.05);margin-bottom:8px;flex-wrap:wrap}
	.ns-tc-policy.long{border-color:rgba(142,217,192,.4);background:rgba(142,217,192,.05)}
	.ns-tc-policy .ico{width:32px;height:32px;border-radius:50%;border:2px solid #2DD4FF;display:flex;
		align-items:center;justify-content:center;color:#2DD4FF;font-size:14px;flex:none}
	.ns-tc-policy.long .ico{border-color:#8ED9C0;color:#8ED9C0}
	.ns-tc-policy .body{flex:1;min-width:220px}
	.ns-tc-policy .body .l1{color:#D7DEE8;font-size:12px;font-weight:600}
	.ns-tc-policy .body .l2{color:#7E8CA0;font-size:10px;margin-top:2px}
	.ns-tc-left{color:#FF7A29;font-size:11px;font-weight:600}
	.ns-tc-left.long{color:#8ED9C0}
	.ns-tc-pill{font-size:9px;border-radius:9px;padding:1px 7px;border:1px solid rgba(45,212,255,.3);color:#2DD4FF}
	.ns-tc-pill.long{color:#8ED9C0;border-color:rgba(142,217,192,.35)}
	.ns-tc-msg{font-size:11px;line-height:1.7;margin:8px 0;padding:7px 10px;border-radius:4px;background:rgba(45,212,255,.05);color:#8ED9C0}
	.ns-tc-msg.err{color:#FF7A29;background:rgba(255,122,41,.07)}
	`]);
}

/* ---------------- 数据（全部后台并行，互不等待） ---------------- */
// 流量调度：读取策略列表（读时惰性清除过期项）。
function loadIPLimit() {
	return RPC.ipls().then(function(r){
		S.tc.rules = (r && r.rules) || []; S.tc.ready = true; S.tc.err = '';
		if (S.tab === 'tc') paintTrafficControl();
	}).catch(function(e){ S.tc.ready = true; S.tc.err = String(e); if (S.tab === 'tc') paintTrafficControl(); });
}
function loadQoS() {
	var q = S.tc.qos;
	return RPC.qsts().then(function(r){
		if (!r) return;
		q.on = r.on === true; q.source = r.source || 'none';
		q.available = (r.available || []).slice();
		q.iface = q.iface || r.interface || (q.available[0] || '');
		if (r.up_mbps) q.up = r.up_mbps;
		if (r.down_mbps) q.down = r.down_mbps;
		if (S.tab === 'tc') paintTrafficControl();
	}).catch(function(e){ q.msg = '状态读取失败：'+String(e); q.msgErr = true; if (S.tab === 'tc') paintTrafficControl(); });
}
function loadStatus() {
	return RPC.status().then(function(r){ S.status = r || {}; S.ready.status = true; if (S.tab === 'overview') paintOverview(); })
		.catch(function(e){ S.status = { error: String(e) }; S.ready.status = true; });
}
function loadDetect(fresh) {
	if (S.inflight.detect) return Promise.resolve();
	S.inflight.detect = true;
	return RPC.detect(fresh ? 1 : 0).then(function(r){ S.detect = r || {}; S.ready.detect = true; if (S.tab === 'wizard') paintWizard(); })
		.catch(function(e){ S.detect = { error: String(e) }; S.ready.detect = true; if (S.tab === 'wizard') paintWizard(); })
		.then(function(){ S.inflight.detect = false; });
}
function loadFlow() {
	if (S.inflight.flow) return Promise.resolve();
	S.inflight.flow = true;
	return RPC.flow(S.range).then(function(r){
		S.flow = r || {}; S.ready.flow = true;
		if (S.tab === 'overview') paintOverview();
		startPolling();
	}).catch(function(e){
		S.flow = { error: String(e) }; S.ready.flow = true;
		if (S.tab === 'overview') paintOverview();
	}).then(function(){ S.inflight.flow = false; });
}
function loadQuery() {
	if (S.inflight.query) return Promise.resolve();
	S.inflight.query = true;
	return RPC.query(S.filters, S.page, S.size).then(function(r){ S.q = r || {}; S.ready.query = true; if (S.tab === 'audit') paintAudit(); })
		.catch(function(e){ S.q = { error: String(e) }; S.ready.query = true; if (S.tab === 'audit') paintAudit(); })
		.then(function(){ S.inflight.query = false; });
}
function refreshFlow() { return loadFlow(); }
function refreshQuery() { return loadQuery(); }
function refreshCfg() { return RPC.get().then(function(r){ S.cfg = r || {}; S.ready.cfg = true; renderTabs(); if (S.tab === 'config') paintConfig(); }).catch(function(){}); }
function startPolling() {
	clearInterval(S.timer);
	var sec = Number(S.cfg.refresh || 3);
	S.timer = setInterval(function(){ if (S.tab === 'overview' && !document.hidden) loadFlow(); }, (sec > 0 ? sec : 3) * 1000);
}

// 只有 config_get（读取本地 UCI，最快）决定默认落地页；检测/流量/审计全部后台起步。
function bootstrap() {
	return RPC.get().then(function(r){
		S.cfg = r || {}; S.ready.cfg = true;
		var h = String(location.hash || '').replace('#','');
		if (['overview','tc','audit','wizard','config'].indexOf(h) >= 0) S.tab = h;
		else S.tab = wizardDone() ? 'overview' : 'wizard';
		renderTabs();
		setTab(S.tab);
		loadStatus(); loadDetect(); loadFlow(); loadQuery();
	}).catch(function(e){
		S.ready.cfg = true;
		S.tab = 'wizard';
		S.cfgError = '配置读取失败：' + String(e) + ' · 可在「设置」页重试，其余页仍可查看。';
		setTab('wizard');
		loadStatus(); loadDetect(); loadFlow(); loadQuery();
	});
}

/* ---------------- 骨架 ---------------- */
// 向导完成后收起「初始化向导」入口；配置页仍保留「重新运行初始化向导」。
function renderTabs() {
	if (!S.tabs) return;
	S.tabs.innerHTML = '';
	var list = [['overview','总览'],['tc','流量调度'],['audit','回溯审计']];
	if (!wizardDone() || S.wiz.rerun) list.push(['wizard','初始化向导']);
	list.push(['config','设置']);
	list.forEach(function(t){
		var b = E2('button', {'class':'ns-tab'+(S.tab===t[0]?' on':''), 'data-tab':t[0]}, [t[1]]);
		b.addEventListener('click', function(){ setTab(t[0]); });
		S.tabs.appendChild(b);
	});
}

function shell() {
	var wrap = E2('div', {'class':'ns-wrap'});
	wrap.appendChild(styles());
	S.tabs = E2('div', {'class':'ns-tabs'});
	wrap.appendChild(S.tabs);
	renderTabs();
	S.bannerEl = E2('div', {}); wrap.appendChild(S.bannerEl);  // 仅承载配置读取失败的一行弱提示
	S.body = E2('div', {}); wrap.appendChild(S.body);
	S.wrap = wrap;
	return wrap;
}

function setTab(t) {
	S.tab = t;
	renderTabs();
	clearInterval(S.timer);
	if (S.tab === 'overview' && S.ready.flow) startPolling();
	if (S.tab === 'wizard' && !S.ready.detect) loadDetect();
	if (S.tab === 'audit' && !S.ready.query) loadQuery();
	if (S.tab === 'tc') { loadIPLimit(); loadQoS(); }
	paintBody();
}

function paintBody() {
	S.body.innerHTML = '';
	S.bannerEl.innerHTML = S.cfgError ? '<div class="ns-note err">' + esc(S.cfgError) + '</div>' : '';
	if (!S.ready.cfg) return paintBoot();
	if (S.tab === 'overview') paintOverview();
	else if (S.tab === 'tc') paintTrafficControl();
	else if (S.tab === 'audit') paintAudit();
	else if (S.tab === 'wizard') paintWizard();
	else paintConfig();
}

function paintBoot() {
	var c = E2('div', {'class':'ns-card'});
	c.appendChild(E2('h3', {}, ['网络调度 · 正在就绪']));
	c.appendChild(E2('div', {'class':'ns-boot-lead'}, ['页面已打开。配置、能力检测与流量在后台并行读取，不会整页转圈，也不需要等检测完成。']));
	[['① 读取配置','决定进入总览还是初始化向导（约 1 秒）'],
	 ['② 能力检测','九项只读探测，约 5–10 秒，只影响模式判定'],
	 ['③ 运行状态与流量','填充指标、流向图与连接事件流']].forEach(function(x, i){
		var r = E2('div', {'class':'ns-boot-row'});
		r.appendChild(E2('span', {'class': i === 0 ? 'ns-spin' : 'ns-boot-dot'}, []));
		r.appendChild(E2('b', {}, [x[0]]));
		r.appendChild(E2('span', {'class':'ns-hint'}, [x[1]]));
		c.appendChild(r);
	});
	c.appendChild(E2('div', {'class':'ns-boot-cta'}, [
		E2('b', {}, ['接下来会发生什么：']), E2('br', {}, []),
		'首次使用会进入「初始化向导」，按 5 步完成一次配置并写入；已配置过会直接进入「总览」。就绪后上方页签即可点击，随时可改设置项。'
	]));
	c.appendChild(E2('div', {'class':'ns-boot-note'}, [E2('span', {'class':'ns-spin'}, []), '后台加载中…（约 1–2 秒出首页）']));
	S.body.appendChild(c);
}

function paintOverview() {
	var f = S.flow || {}, st = S.status || {};
	S.body.innerHTML = '';

	// 1) 顶部指标行
	var mc = E2('div', {'class':'ns-grid', style:'margin-bottom:14px'});
	if (!S.ready.flow) {
		for (var i = 0; i < 5; i++) {
			var sk = E2('div', {'class':'ns-metric'});
			sk.appendChild(E2('div', {'class':'ns-skel', style:'width:70%;height:18px;margin-bottom:6px'}));
			sk.appendChild(E2('span', {}, ['读取中'])); mc.appendChild(sk);
		}
	} else (f.metrics || []).forEach(function(m){
		var d = E2('div', {'class':'ns-metric'});
		d.appendChild(E2('b', {}, [m.name.indexOf('占比') >= 0 ? (Number(m.value)*100).toFixed(0)+'%' : (m.name.indexOf('MB')>=0 ? mb(m.value) : String(Math.round(Number(m.value)*10)/10))]));
		d.appendChild(E2('span', {}, [esc(m.name)]));
		d.appendChild(E2('div', {'class':'ns-bar'}, [E2('i', {style:'width:'+Math.min(100, Number(m.value)*2)+'%'+ (m.name.indexOf('未知')>=0 ? ';background:#FF7A29' : '')})]));
		mc.appendChild(d);
	});
	S.body.appendChild(mc);

	// 2) 双栏：左流向图 / 右连接事件流
	var main = E2('div', {'class':'ns-main'});
	var card = E2('div', {'class':'ns-card'});
	var h3 = E2('h3', {}, ['实时流量路径']);
	var shown = (f.nodes || []).filter(function(n){ return n.kind === 'device'; }).length;
	h3.appendChild(E2('span', {'class':'ns-tag'}, [
		(S.ready.flow ? '下行 ' + mb(f.total_down_mb || 0) + ' · 上行 ' + mb(f.total_up_mb || 0) + ' · 客户端 ' + shown + '/' + (f.dev_total || shown) : '数据加载中')
	]));
	var ws = E2('select', {'class':'ns-in', style:'width:auto;float:right;padding:3px 6px;font-size:10px'});
	[['1','聚焦 1s'],['3','聚焦 3s'],['5','聚焦 5s']].forEach(function(o){
		var op = E2('option', {value:o[0]}, [o[1]]); if (String(S.focusSec) === o[0]) op.selected = true; ws.appendChild(op);
	});
	ws.addEventListener('change', function(){ S.focusSec = Number(ws.value) || 5; repaintFlow(); });
	h3.appendChild(ws);
	card.appendChild(h3);
	S.flowHost = E2('div', {});
	card.appendChild(S.flowHost);
	var fb = E2('div', {'class':'ns-focus'});
	S.focusText = E2('span', {'class':'ft'});
	fb.appendChild(S.focusText);
	var lk = E2('button', {'class':'ns-btn'}, ['锁定 / 解除聚焦']);
	lk.addEventListener('click', function(){
		if (S.lockDev) { S.lockDev = ''; S.focusDev = ''; repaintFlow(); }
		else if (S.focusDev) { S.lockDev = S.focusDev; repaintFlow(); }
	});
	fb.appendChild(lk);
	card.appendChild(fb);
	S.flowHost.appendChild(flowSVG(f));
	var lg = E2('div', {'class':'ns-legend'});
	[['线宽 = 实时吞吐','particle'],['粒子 = 速率','particle'],['颜色 = 异常 / 拥塞','e'],['虚线 = 路径不可判定','g']].forEach(function(x){
		lg.appendChild(E2('span', {}, [E2('i', {'class': x[1] === 'e' ? 'e' : x[1] === 'g' ? 'g' : ''}, []), x[0]]));
	});
	lg.appendChild(E2('span', {}, ['线宽 = 吞吐 · 粒子 = 速率 · 数值固定在节点第二行 · 悬停源 IP 聚焦 · 点击节点下钻']));
	card.appendChild(lg);
	main.appendChild(card);

	var ec = E2('div', {'class':'ns-card'});
	ec.appendChild(E2('h3', {}, ['连接事件流', E2('span', {'class':'ns-tag'}, ['LIVE / CONNECTIONS'])]));
	var evs = f.events || [];
	if (!S.ready.flow) ec.appendChild(E2('div', {'class':'ns-hint'}, ['正在读取连接事件…']));
	else if (!evs.length) ec.appendChild(E2('div', {'class':'ns-hint'}, ['当前无连接事件。采集器启动后，这里会显示真实连接流，不使用装饰数据。']));
	evs.slice().reverse().slice(0, 12).forEach(function(e){
		var warn = e.path === 'unknown' || e.fake_ip;
		var d = E2('div', {'class':'ns-ev'+(warn?' warn':'')});
		d.appendChild(E2('span', {}, [esc(e.dev || e.dev_ip || '未知设备') + ' → ' + esc(e.host || e.dip || '未知目的') + ' · ' + esc(pathLabel(e))]));
		d.appendChild(E2('span', {'class':'t'}, [ts(e.ts) + ' ' + mb(Number(e.down || 0)/1048576) + (warn ? ' ⚠' : '')]));
		d.addEventListener('click', function(){ drill('q', e.host || e.dip || ''); });
		ec.appendChild(d);
	});
	ec.appendChild(E2('div', {'class':'ns-hint', style:'margin-top:8px'}, [esc(f.note || '捕获率受采集频率限制，不构成完整流量审计')]));
	main.appendChild(ec);
	S.body.appendChild(main);

	// 3) AI 分析入口 + 状态行（单独一行，不占图的一屏）
	var ai = E2('div', {'class':'ns-ai-bar'});
	ai.appendChild(E2('div', {'class':'txt'}, [E2('b', {}, ['AI 分析入口']), ' · 把同一套证据打包成诊断提示词并复制，交给 WrtAfterAI Skill 判断；没有拥塞时明确说「不建议调控」。']));
	var b1 = E2('button', {'class':'ns-btn primary'}, ['让 AI 诊断当前流量']);
	b1.addEventListener('click', function(){ aiEntry('', '', ai); });
	ai.appendChild(b1);
	var sel = E2('select', {'class':'ns-in', style:'width:auto'});
	[['1h','最近 1 小时'],['10min','最近 10 分钟'],['6h','最近 6 小时'],['24h','最近 24 小时'],['7d','最近 7 天']].forEach(function(o){
		var op = E2('option', {value:o[0]}, [o[1]]); if (S.range === o[0]) op.selected = true; sel.appendChild(op);
	});
	sel.addEventListener('change', function(){ S.range = sel.value; refreshFlow(); });
	ai.appendChild(sel);
	S.body.appendChild(ai);
	// 结果区常驻且由 S.ai 状态重建：3s 轮询重绘不会再把诊断上下文抹掉。
	var aiOut = E2('div', {id:'ns-ai-out'});
	S.body.appendChild(aiOut);
	paintAIResult(aiOut);
	S.body.appendChild(E2('div', {'class':'ns-hint', style:'margin-top:8px'}, [
		'采集器：' + esc(st.collector || '—') + ' · ' + esc(st.collector_note || '') + ' · 分区：' + esc(st.partition || '—') +
		' · WAN 出口 ' + esc(String(st.wan_count || 0)) + ' 个 · 面板刷新 ' + esc(String(S.cfg.refresh || 3)) + 's'
	]));
}

// 点击节点/事件 → 带筛选跳到回溯审计；图表、表格、筛选框共用同一份 query 结果。
function drill(field, value) {
	if (!value) return;
	S.filters = {}; S.filters[field] = value; S.page = 1; S.sel = null;
	S.drillNote = '已从总览下钻：筛选 ' + field + ' = ' + esc(value);
	setTab('audit');
	refreshQuery();
}

/* ---------------- 五阶段动态流向图（Sankey 式固定列 + focus/context） ---------------- */
// focus 由后端按最近 30s 预聚合，前端按 1/3/5s 即时过滤，不再为 hover 发 RPC。
function focusList(f, dev) {
	// 后端已按 range 窗口与「每个出口至少一个代表目的」截到上限，前端不再二次截断。
	if (!dev) return (f.destinations || []);
	var all = (f.focus || {})[dev] || [], at = Number(f.at) || Math.floor(Date.now() / 1000);
	return all.filter(function(x){ return Number(x.last || 0) >= at - S.focusSec; }).slice(0, 5);
}
function activeDev() { return S.lockDev || S.focusDev; }
function setFocusDev(dev) {
	dev = dev || '';
	if (S.lockDev || dev === S.focusDev) return;
	S.focusDev = dev;
	repaintFlow();
}
function repaintFlow() {
	if (!S.flowHost || !S.ready.flow) return;
	S.flowHost.innerHTML = '';
	S.flowHost.appendChild(flowSVG(S.flow || {}));
}
function updateFocusBar(f, dev, list) {
	if (!S.focusText) return;
	var nodes = f.nodes || [], lan = '', eg = [];
	nodes.forEach(function(n){
		if (n.kind === 'lan') lan = n.label;
		if (n.kind === 'egress') eg.push(n.label);
	});
	var chain = (lan || '—') + ' → ' + (eg.join(' / ') || '—');
	if (!dev) {
		S.focusText.textContent = '默认展示所选时间窗内的目的节点；悬停左侧源 IP 则显示它最近 ' + S.focusSec +
			' 秒的目的并高亮整条链路；点击节点下钻回溯审计。当前链路：' + chain +
			'（物理端口均为实测值，判不出出口的节点标「出口未知」）';
		return;
	}
	var parts = list.map(function(d){ return d.label + ' ' + mb(d.mb); });
	S.focusText.textContent = (S.lockDev ? '已锁定' : '悬停') + ' ' + dev + ' · 最近 ' + S.focusSec + 's · ' +
		list.length + ' 个目的：' + (parts.length ? parts.join(' / ') : '该时间窗内无事件（采集频率约 2s，1s 窗口可能为空）') +
		' · 链路 ' + chain;
}

// 按列内容估算宽度后截断，完整值仍保留在 <title>；避免长域名撑破节点框。
function fit(s, px, size) {
	s = String(s == null ? '' : s);
	var lim = px / ((Number(size) || 11) / 11), w = 0, out = '';
	for (var i = 0; i < s.length; i++) {
		w += s.charCodeAt(i) > 255 ? 11 : 6.1;
		if (w > lim) return out + '…';
		out += s.charAt(i);
	}
	return out;
}

function flowSVG(f) {
	// 前三列内容短用窄档，后两列（出口/链、目的域名）用宽档，间隙统一 60。
	var W = 1040, H = 520, COLS = [16, 192, 368, 544, 780], NWIDTH = [116,116,116,176,176];
	var TOP = 58, BOT = H - 38;
	var NS = 'http://www.w3.org/2000/svg';
	var svg = document.createElementNS(NS, 'svg');
	svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
	svg.setAttribute('class', 'ns-svg');
	function el(tag, attrs, text) {
		var e = document.createElementNS(NS, tag);
		if (attrs) Object.keys(attrs).forEach(function(k){ if (attrs[k] != null) e.setAttribute(k, attrs[k]); });
		if (text != null) e.textContent = text;
		return e;
	}
	if (!S.ready.flow) {
		svg.appendChild(el('text', {x:20, y:44, fill:'#7E8CA0', 'font-size':12}, '正在后台读取流量数据…'));
		return svg;
	}
	var stages = f.stages || ['客户端 · 源 IP', 'LAN 入端口', '路径判定', '物理出口 / 链', '目的节点'];
	stages.forEach(function(t, i){
		svg.appendChild(el('text', {x:COLS[i], y:28, fill:'#7E8CA0', 'font-size':11}, t));
		if (i > 0) svg.appendChild(el('line', {x1:COLS[i]-30, y1:38, x2:COLS[i]-30, y2:H-22,
			stroke:'rgba(45,212,255,.1)', 'stroke-dasharray':'3 6'}));
	});
	var dev = activeDev(), list = focusList(f, dev);
	var baseNodes = (f.nodes || []).slice();
	var firstEg = '';
	baseNodes.forEach(function(n){ if (n.kind === 'egress' && !firstEg) firstEg = n.id; });
	var dests = list.map(function(d){
		return {id:'dest:' + d.key, label:d.label, kind:'dest', stage:4, bytes:d.mb, conns:d.conns,
			color: d.path === '未知' ? C.gray : C.cyan, size:1, filter_field:'q', filter_key:d.key};
	});
	var nodes = baseNodes.concat(dests);
	var links = (f.links || []).slice();
	// 同一目的可同时走代理与直连：后端按实测给 vias[]，逐条连线，不再只挂一个出口。
	dests.forEach(function(n, i){
		var vias = (list[i].vias && list[i].vias.length) ? list[i].vias :
			[{id:list[i].via || firstEg, mb:list[i].mb}];
		vias.forEach(function(v){
			var via = v.id || list[i].via || firstEg, rate = Number(v.mb || 0);
			if (via) links.push({from:via, to:n.id, rate:rate, width:1 + rate/20,
				color: dev ? C.cyan : '#4B7C91', dash:false, label:n.label});
		});
	});
	if (!nodes.length) {
		svg.appendChild(el('text', {x:20, y:60, fill:'#7E8CA0', 'font-size':12}, '暂无可判定的流向数据（降级视图）'));
		updateFocusBar(f, dev, list);
		return svg;
	}
	// 固定列布局：按列内节点数居中分布，行间距上限 78，数据刷新不跳动。
	var byStage = {}, pos = {}, ids = {};
	nodes.forEach(function(n){ (byStage[n.stage] = byStage[n.stage] || []).push(n); });
	Object.keys(byStage).forEach(function(st){
		var a = byStage[st], n = a.length, x = COLS[Number(st)] || 16, w = NWIDTH[Number(st)] || 116;
		var step = Math.min(78, (BOT - TOP) / Math.max(n, 1));
		var startY = (TOP + BOT) / 2 - step * (n - 1) / 2;
		a.forEach(function(nd, i){ pos[nd.id] = {x:x, y:startY + step * i, w:w, h:36}; ids[nd.id] = 1; });
	});
	var adj = {};
	links.forEach(function(l, i){
		(adj[l.from] = adj[l.from] || []).push(i);
		(adj[l.to] = adj[l.to] || []).push(i);
	});
	// 连线只编码吞吐（线宽）与速率（粒子），数值不再压在曲线中点，避免重叠。
	var linkEls = [];
	links.forEach(function(l){
		var a = pos[l.from], b = pos[l.to];
		if (!a || !b) { linkEls.push({path:null, dot:null}); return; }
		var x1 = a.x + a.w, y1 = a.y, x2 = b.x, y2 = b.y, gap = x2 - x1;
		var d = 'M' + x1 + ' ' + y1 + ' C' + (x1 + gap*.55) + ' ' + y1 + ' ' + (x2 - gap*.55) + ' ' + y2 + ' ' + x2 + ' ' + y2;
		var path = el('path', {d:d, fill:'none', stroke:l.color || C.cyan,
			'stroke-width':String(Math.max(1, Math.min(9, Number(l.width || 1))))});
		if (l.dash) path.setAttribute('stroke-dasharray', '6 5');
		svg.appendChild(path);
		var dot = null;
		if (S.cfg.anim !== 0 && !l.dash) {
			dot = el('circle', {r:'2.4', fill:l.color || C.cyan});
			dot.appendChild(el('animateMotion', {dur:(Number(l.rate) > 10 ? '1.1s' : '2.4s'), repeatCount:'indefinite', path:d}));
			svg.appendChild(dot);
		}
		linkEls.push({path:path, dot:dot});
	});
	// 邻接索引在渲染时一次算好：hover 只切 opacity，不做逐帧拓扑计算。
	function activeSet(name) {
		var s = {nodes:{}, links:{}}, q = ['dev:' + name], seen = {};
		while (q.length) {
			var id = q.shift();
			if (seen[id]) continue;
			seen[id] = 1; s.nodes[id] = 1;
			(adj[id] || []).forEach(function(i){
				var L = links[i];
				if (L.from !== id) return;
				s.links[i] = 1;
				if (pos[L.to]) q.push(L.to);
			});
		}
		return s;
	}
	var A = dev ? activeSet(dev) : null;
	linkEls.forEach(function(o, i){
		if (!o.path) return;
		o.path.setAttribute('opacity', A ? (A.links[i] ? '1' : '.09') : (links[i].dash ? '.38' : '.7'));
		if (o.dot) o.dot.setAttribute('opacity', A && !A.links[i] ? '.05' : '1');
	});
	nodes.forEach(function(nd){
		if (!ids[nd.id]) return;
		var p = pos[nd.id], g = el('g', {});
		var sub = mb(nd.bytes || 0) + (nd.conns ? ' · ' + nd.conns + ' 连接' : '');
		g.appendChild(el('title', {}, nd.label + ' · ' + sub + (nd.sub ? ' · ' + nd.sub : '') +
			(nd.filter_key ? ' · 点击筛选该维度的连接事件' : '')));
		g.appendChild(el('rect', {x:p.x, y:p.y-18, width:p.w, height:p.h, rx:4,
			fill:'rgba(11,14,20,.9)', stroke:nd.color || C.cyan, 'stroke-opacity':'.6'}));
		g.appendChild(el('text', {x:p.x+9, y:p.y-3, fill:nd.color || C.cyan, 'font-size':11}, fit(nd.label, p.w-18, 11)));
		g.appendChild(el('text', {x:p.x+9, y:p.y+11, fill:'#7E8CA0', 'font-size':9}, fit(sub, p.w-18, 9)));
		if (A) g.setAttribute('opacity', A.nodes[nd.id] ? '1' : '.14');
		if (nd.kind === 'device') {
			g.style.cursor = 'pointer';
			g.addEventListener('mouseover', function(){ setFocusDev(nd.dev || nd.label); });
			g.addEventListener('click', function(ev){
				if (ev && ev.stopPropagation) ev.stopPropagation();
				drill('dev', nd.dev || nd.label);
			});
		} else if (nd.filter_key) {
			g.style.cursor = 'pointer';
			g.addEventListener('click', function(ev){
				if (ev && ev.stopPropagation) ev.stopPropagation();
				drill(nd.filter_field || 'q', nd.filter_key);
			});
		}
		svg.appendChild(g);
	});
	// 鼠标离开整张图才清除聚焦，避免重建节点后 mouseout/mouseover 循环闪烁。
	svg.addEventListener('mouseleave', function(){ if (!S.lockDev) setFocusDev(''); });
	svg.addEventListener('click', function(){
		if (S.lockDev) { S.lockDev = ''; S.focusDev = ''; repaintFlow(); }
	});
	if ((f.dev_total || 0) > MAX_DEV_NODES) {
		svg.appendChild(el('text', {x:16, y:H-10, fill:'#5C6878', 'font-size':10},
			'仅显示流量前 ' + MAX_DEV_NODES + ' 个客户端，共 ' + f.dev_total + ' 个；完整列表见「回溯审计」'));
	}
	updateFocusBar(f, dev, list);
	return svg;
}

/* AI 分析入口：一次点击给出「可直接交给 Skill 的诊断提示词」+ 一键复制。
   结果存在 S.ai 里，由 paintOverview() 每次重绘时按状态重建，不受 3s 轮询清空影响。
   LuCI 走 http:// 非安全上下文，navigator.clipboard 多数不可用，需 execCommand 降级 +
   明文 textarea 兜底，浏览器全部拒绝时仍能手动全选复制。 */
function buildAIPrompt(r, eventID, target) {
	var lines = ['[WrtAfterAI 网络调度 · AI 诊断请求]',
		'范围：' + (eventID ? '连接事件 ' + eventID : target ? '目标 ' + target : '全局最近连接事件'),
		'运行模式：' + (r.mode || '未知') + ' · 时间窗：' + (S.range || '1h'),
		'WAN 出口：' + ((r.wans || []).map(function(w){ return (w.name || '?') + '(' + (w.device || '?') + ',' + (w.proto || '?') + ')'; }).join(' / ') || '未知'),
		'降级理由：' + ((r.degraded_reasons || []).join(' / ') || '无'), '',
		'事实（observations，已确认，不得改写为推断）：'];
	var obs = (r.observations || []).slice(0, 12);
	if (!obs.length) lines.push('- 无'); else obs.forEach(function(x){ lines.push('- ' + x); });
	lines.push('', '证据（evidence，' + (r.evidence || []).length + ' 条连接事件，下列最多 20 条摘要）：');
	(r.evidence || []).slice(0, 20).forEach(function(e){
		lines.push('- ' + ts(e.ts || e.start) + ' ' + (e.dev || e.dev_ip || '未知设备') + ' → ' +
			(e.host || e.dip || '未知目的') + ' · ' + (e.path || '未知路径') + ' · 出口 ' + (e.egress || '未知') +
			' · 上下行 ' + mb(Number(e.up || 0) / 1048576) + '/' + mb(Number(e.down || 0) / 1048576));
	});
	lines.push('', '未知（unknowns，不得当成事实或推断）：');
	var unk = (r.unknowns || []).slice(0, 8);
	if (!unk.length) lines.push('- 无'); else unk.forEach(function(x){ lines.push('- ' + x); });
	lines.push('',
		'请用 WrtAfterAI Skill 调用 router.net_diagnose（按需配合 router.net_paths / router.net_events）完成诊断：',
		'1. 回答必须区分「事实 / 推断 / 未知」三层，不得把推测写成事实；',
		'2. 优先排除非带宽因素（代理节点、DNS、无线重传），只有确认真实本地带宽竞争且定位到接口与方向时才建议调控；',
		'3. 若无本地带宽竞争，明确写「不建议调整流量分配」并到此为止，不硬给策略；',
		'4. 本页只读：任何调控都只是建议；如需执行由 Skill 走 MCP 受控工具（干跑 + 确认 + 回滚）。');
	return lines.join('\n');
}

function refreshAIResult() {
	var box = document.getElementById('ns-ai-out');
	if (box) paintAIResult(box);
}

// 总览页有常驻容器；回溯审计的证据卡里点「让 AI 分析这条链路」时现场补一个同 id 容器。
function aiOutHost(host) {
	var box = document.getElementById('ns-ai-out');
	if (box) return box;
	if (!host) return null;
	box = E2('div', {id:'ns-ai-out'});
	host.appendChild(box);
	return box;
}

function paintAIResult(box) {
	var a = S.ai;
	box.innerHTML = '';
	if (a.state === 'idle') return;
	var d = E2('div', {'class':'ns-detail'});
	if (a.state === 'pending') {
		d.textContent = '正在打包诊断上下文…';
		box.appendChild(d);
		return;
	}
	if (a.state === 'error') {
		d.innerHTML = '<b style="color:#FF7A29">AI 诊断上下文获取失败</b><br>' + esc(a.err) +
			'<br><span class="ns-hint">可重试；面板数据与采集器不受影响。</span>';
		box.appendChild(d);
		return;
	}
	var r = a.data || {};
	d.innerHTML = '<b style="color:#2DD4FF">AI 诊断上下文已就绪</b><br>' +
		'事实：' + ((r.observations || []).slice(0, 6).map(esc).join(' / ') || '无') + '<br>' +
		'证据：' + (r.evidence || []).length + ' 条连接事件 · 模式 ' + esc(r.mode || '') + '<br>' +
		'未知：' + ((r.unknowns || []).slice(0, 4).map(esc).join(' / ') || '无');
	var bar = E2('div', {style:'margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap'});
	var btn = E2('button', {'class':'ns-btn primary'}, ['复制诊断提示词']);
	btn.addEventListener('click', copyAIPrompt);
	bar.appendChild(btn);
	bar.appendChild(E2('span', {'class':'ns-hint', id:'ns-ai-copy'}, [esc(a.copy || '复制后粘贴到 WorkBuddy，用 WrtAfterAI Skill 诊断')]));
	d.appendChild(bar);
	var ta = E2('textarea', {'class':'ns-in', id:'ns-ai-prompt', readonly:'readonly',
		style:'width:100%;min-height:120px;margin-top:8px;font-size:11px;line-height:1.6;resize:vertical'});
	ta.value = a.prompt;
	d.appendChild(ta);
	d.appendChild(E2('div', {'class':'ns-hint'}, [
		'Skill 负责判断、MCP 负责受控能力；页面不代替 AI 下结论。本页只给建议，不应用任何调控策略。']));
	box.appendChild(d);
}

function copyAIPrompt() {
	var p = S.ai.prompt;
	if (!p) return;
	function done(ok, why) {
		S.ai.copy = ok ? '已复制，粘贴到 WorkBuddy 即可让 Skill 诊断'
			: '自动复制被拒绝（' + (why || '浏览器限制') + '），请手动全选上面的文本框复制';
		var s = document.getElementById('ns-ai-copy');
		if (s) s.textContent = S.ai.copy;
	}
	function legacy() {
		var ta = document.getElementById('ns-ai-prompt');
		if (!ta) return done(false, '文本框不可用');
		ta.focus(); ta.select();
		try { ta.setSelectionRange(0, p.length); } catch (e) {}
		var ok = false;
		try { ok = document.execCommand('copy') === true; } catch (e) { return done(false, String(e)); }
		done(ok, '非安全上下文或剪贴板权限');
	}
	if (navigator.clipboard && navigator.clipboard.writeText) {
		navigator.clipboard.writeText(p).then(function(){ done(true, ''); }).catch(legacy);
	} else legacy();
}

function aiEntry(eventID, target, host) {
	var box = aiOutHost(host);
	S.ai = { state: 'pending', data: null, prompt: '', eventID: eventID || '', target: target || '', err: '', copy: '' };
	if (box) paintAIResult(box);
	RPC.ctx(eventID, target).then(function(r){
		S.ai.state = 'ready';
		S.ai.data = r || {};
		S.ai.prompt = buildAIPrompt(r || {}, eventID || '', target || '');
		refreshAIResult();
	}).catch(function(e){
		S.ai.state = 'error';
		S.ai.err = String(e);
		refreshAIResult();
	});
}

/* ---------------- 回溯审计 ---------------- */
/* ---------------- 流量调度 V0.2.1 ----------------
 * 两层 QoS：全局 CAKE（接口整形，走 V0.2 net_qos_*）+ 按 IP 限流（flower+police）。
 * 全局整形通过后端复用 sqm UCI；本页按 IP 部分走 netsched 子命令（文件 token 两阶段）。
 */
function isIPv4(s) {
	s = String(s || '').trim();
	if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(s)) return false;
	return s.split('.').every(function(x){ return Number(x) >= 0 && Number(x) <= 255; });
}
function tcDevices() {
	var f = S.flow || {};
	var out = [];
	(f.nodes || []).forEach(function(n){
		if (n.kind !== 'device') return;
		var label = n.label || n.dev || '未知设备';
		// 显示名是探测到的主机名；限流目标必须是后端透出的真实 IPv4（dev_ip），
		// 绝不能把主机名写进按 IP 限流策略。没有合法 IP 时只展示、不可限速。
		var ip = isIPv4(n.dev_ip) ? n.dev_ip : (isIPv4(n.dev) ? n.dev : '');
		out.push({ label: label, ip: ip, dev: n.dev || label, mb: n.bytes || 0, conns: n.conns || 0 });
	});
	// 去重（同一设备名可能多节点），按流量降序。
	var seen = {}, uniq = [];
	out.forEach(function(d){
		var k = d.dev || d.label;
		if (seen[k]) return; seen[k] = 1; uniq.push(d);
	});
	uniq.sort(function(a,b){ return (b.mb||0) - (a.mb||0); });
	return uniq;
}
function tcLimited(ip) {
	for (var i=0;i<S.tc.rules.length;i++) if (S.tc.rules[i].ip === ip) return S.tc.rules[i];
	return null;
}
function tcLeft(v) {
	v = Number(v||0); var m = Math.floor(v/60), s = v%60;
	return (m<10?'0':'')+m+':'+(s<10?'0':'')+s;
}
function tcMsg(text, isErr) {
	return E2('div', {'class':'ns-tc-msg'+(isErr?' err':'')}, [text]);
}

function paintTrafficControl() {
	var host = S.body;
	host.innerHTML = '';
	var t = S.tc;
	var wrap = E2('div', {});

	// 标题
	var title = E2('div', {'class':'ns-card'});
	title.appendChild(E2('h3', {}, ['流量调度', E2('span', {'class':'ns-tag'}, ['V0.2.4 / 直接设置 · 自动备份'])]));
	title.appendChild(E2('div', {'class':'ns-hint'}, [
		'两层 QoS（服务质量 / 带宽控制）互不覆盖：全局 CAKE 整形整条 WAN 出口，按 IP 限流只掐指定设备。',
		E2('br', {}),
		'应用即写：前端自动完成依赖校验与确认，后端保留写前备份、失败回滚与全程审计，不再单独展示干跑步骤。'
	]));
	wrap.appendChild(title);

	// 引擎状态
	var eng = E2('div', {'class':'ns-card'});
	eng.appendChild(E2('h3', {}, ['流控引擎状态', E2('span', {'class':'ns-tag'}, ['READ ONLY'])]));
	var grid = E2('div', {'class':'ns-tc-eng'});
	[['tc 命令', '可用 · flower + police', '按 IP 硬限速所需能力', 'ok'],
	 ['接口整形 CAKE', '已启用', 'V0.2 全局公平队列 · WAN 出口', 'ok'],
	 ['挂载出口', '运行时枚举', '仅 WAN，管理通道不受影响', ''],
	 ['生效策略', t.rules.length + ' 条', '临时到期自动撤销 / 长期手动撤销', t.rules.length ? 'warn' : 'ok']
	].forEach(function(x){
		var m = E2('div', {'class':'ns-tc-metric'});
		m.appendChild(E2('div', {'class':'k'}, [x[0]]));
		m.appendChild(E2('div', {'class':'v'+(x[3]?' '+x[3]:'')}, [x[1]]));
		m.appendChild(E2('div', {'class':'s'}, [x[2]]));
		grid.appendChild(m);
	});
	eng.appendChild(grid);
	wrap.appendChild(eng);

	// 主布局：左 = 设备表 + 已生效策略；右 = 全局整形 + 按 IP 限流
	var main = E2('div', {'class':'ns-tc-main'});
	var colL = E2('div', {});
	var colR = E2('div', {});

	// ===== 左列：设备实时流量 =====
	var devCard = E2('div', {'class':'ns-card ns-tc-devcard'});
	var devAll = tcDevices(), devLimit = 8, devs = devAll.slice(0, devLimit);
	var devTag = devAll.length > devLimit
		? '共 '+devAll.length+' 台 · 仅显示流量前 '+devLimit+' 台 · 点行选中'
		: '近 5 分钟聚合 · 点行选中，操作列限流 / 看路径';
	devCard.appendChild(E2('h3', {}, ['设备实时流量', E2('span', {'class':'ns-tag'}, [devTag])]));
	var devBody = E2('div', {'class':'ns-tc-tbl-wrap'});
	if (!S.ready.flow) {
		devBody.appendChild(E2('div', {'class':'ns-hint'}, ['正在读取连接事件…']));
	} else if (!devs.length) {
		devBody.appendChild(E2('div', {'class':'ns-hint'}, ['暂无设备流量数据。采集器启动后，这里会列出可限速的设备。']));
	} else {
		var tbl = E2('table', {'class':'ns-table'});
		var thead = E2('tr', {});
		['设备 / 源地址','下行','上行','连接','策略','操作'].forEach(function(h){ thead.appendChild(E2('th', {}, [h])); });
		tbl.appendChild(E2('thead', {}, [thead]));
		var tb = E2('tbody', {});
		function selectDevice(ip) {
			if (!ip) return;
			t.ip = ip; t.sel = ip; t.up = 20; t.down = 50; t.mode = 'temp'; t.ttl = 1800;
			t.token = ''; t.msg = ''; t.msgErr = false;
			paintTrafficControl();
			var inp = host.querySelector('#ntc-ip'); if (inp) inp.focus();
		}
		function gotoPath(dev) {
			if (!dev) return;
			// 总览聚焦按主机名(nd.dev)匹配，不能用 IP。
			S.lockDev = dev; S.focusDev = dev;
			setTab('overview');
		}
		devs.forEach(function(d){
			var selected = d.ip && t.sel === d.ip;
			var row = E2('tr', {'class':'ns-tc-row'+(selected?' sel':''), style:d.ip?'cursor:pointer':''});
			if (d.ip) {
				row.addEventListener('click', (function(ip){ return function(){ selectDevice(ip); }; })(d.ip));
			}
			var lim = d.ip ? tcLimited(d.ip) : null;
			row.appendChild(E2('td', {}, [(selected?'▸ ':'') + d.label + (d.ip && d.ip!==d.label ? ' · '+d.ip : '')]));
			row.appendChild(E2('td', {}, [mb(d.mb)]));
			row.appendChild(E2('td', {}, ['—']));
			row.appendChild(E2('td', {}, [String(d.conns||0)]));
			row.appendChild(E2('td', {}, [lim ? E2('span', {'class':'ns-tc-pill'+(lim.mode==='long'?' long':'')},
				[lim.mode==='long'?'长期':'限流中']) : E2('span', {'class':'ns-hint'}, [d.ip?'未限制':'无 IP'])]));
			var op = E2('td', {});
			var wrapBtn = E2('span', {'class':'ns-tc-op'}), hasBtn = false;
			if (d.ip) {
				var b = E2('button', {'class':'ns-btn', style:'padding:3px 8px;font-size:10px'}, ['限流']);
				b.addEventListener('click', (function(ip){ return function(ev){
					if (ev && ev.stopPropagation) ev.stopPropagation();
					selectDevice(ip);
				}; })(d.ip));
				wrapBtn.appendChild(b); hasBtn = true;
			}
			if (d.dev) {
				var bp = E2('button', {'class':'ns-btn ghost', style:'padding:3px 8px;font-size:10px'}, ['路径']);
				bp.addEventListener('click', (function(dev){ return function(ev){
					if (ev && ev.stopPropagation) ev.stopPropagation();
					gotoPath(dev);
				}; })(d.dev));
				wrapBtn.appendChild(bp); hasBtn = true;
			}
			op.appendChild(hasBtn ? wrapBtn : E2('span', {'class':'ns-hint'}, ['—']));
			row.appendChild(op);
			tb.appendChild(row);
		});
		tbl.appendChild(tb);
		devBody.appendChild(tbl);
	}
	devCard.appendChild(devBody);
	colL.appendChild(devCard);

	// ===== 右上：全局带宽整形 =====
	var q = S.tc.qos;
	var qosCard = E2('div', {'class':'ns-card'});
	var qosState = q.on
		? '已应用 · 上行 ≤ '+q.up+' / 下行 ≤ '+q.down+' Mbps（出口 '+q.iface+'）'
		: '未设总带宽上限 · CAKE 公平队列运行中';
	qosCard.appendChild(E2('h3', {}, [
		'全局带宽整形',
		E2('span', {'class':'ns-tag'+(q.on?' on':'')}, [q.on ? '已应用' : '未设限'])
	]));
	qosCard.appendChild(E2('div', {'class':'ns-tc-scope-line'}, [
		'当前：'+qosState, E2('br', {}),
		'作用域：整条 WAN 出口 · CAKE 按流公平 · 脚本 piece_of_cake.qos · 管理通道不受影响', E2('br', {}),
		'与自装 SQM / QoSify 冲突时拒绝接管 · 写前备份，失败回滚，全程审计'
	]));

	var qfIf = E2('div', {'class':'ns-tc-fld'});
	qfIf.appendChild(E2('label', {}, ['WAN 出口（仅运行时枚举出的 WAN，管理口不可选）']));
	var ifSel = E2('select', {'class':'ns-in', id:'ntc-qos-if'});
	var ifOpts = q.available.length ? q.available : (q.iface ? [q.iface] : ['wan']);
	ifOpts.forEach(function(n){
		var o = E2('option', {value:n}, [n]);
		if (n === q.iface) o.selected = true;
		ifSel.appendChild(o);
	});
	ifSel.addEventListener('change', function(){ q.iface = ifSel.value; q.token=''; q.msg=''; });
	qfIf.appendChild(ifSel); qosCard.appendChild(qfIf);

	// 上下行合并一行：内容量小，不必各占一行。
	var qfRate = E2('div', {'class':'ns-tc-fld-row'});
	var qfUp = E2('div', {'class':'ns-tc-fld'});
	qfUp.appendChild(E2('label', {}, ['上行带宽（Mbps）']));
	var upIn = E2('input', {'class':'ns-in', id:'ntc-qos-up', type:'number', min:'1', max:'1000', value:String(q.up)});
	upIn.addEventListener('input', function(){ q.up = parseInt(upIn.value,10)||0; q.token=''; });
	qfUp.appendChild(upIn); qfRate.appendChild(qfUp);

	var qfDown = E2('div', {'class':'ns-tc-fld'});
	qfDown.appendChild(E2('label', {}, ['下行带宽（Mbps）']));
	var downIn = E2('input', {'class':'ns-in', id:'ntc-qos-down', type:'number', min:'1', max:'1000', value:String(q.down)});
	downIn.addEventListener('input', function(){ q.down = parseInt(downIn.value,10)||0; q.token=''; });
	qfDown.appendChild(downIn); qfRate.appendChild(qfDown);
	qosCard.appendChild(qfRate);

	var qacts = E2('div', {'class':'ns-tc-actions'});
	var bApply = E2('button', {'class':'ns-btn primary'}, ['应用全局整形']);
	bApply.addEventListener('click', function(){ qosApply(); });
	var bRoll = E2('button', {'class':'ns-btn warn'}, ['回滚到未设限']);
	bRoll.addEventListener('click', function(){ qosRollback(); });
	qacts.appendChild(bApply); qacts.appendChild(bRoll);
	qosCard.appendChild(qacts);
	if (q.msg) qosCard.appendChild(tcMsg(q.msg, q.msgErr));
	colR.appendChild(qosCard);

	// ===== 右下：按 IP 限流 =====
	var limitCard = E2('div', {'class':'ns-card'});
	limitCard.appendChild(E2('h3', {}, ['按 IP 限流', E2('span', {'class':'ns-tag'}, [t.ip ? ('目标 '+t.ip) : '点设备填入或手动输入 IP'])]));
	limitCard.appendChild(E2('div', {'class':'ns-tc-scope-line'}, [
		'仅对目标 IP 生效 · 上行按 src IP、下行按 dst IP 匹配 · 管理通道不限速', E2('br', {}),
		'与自装 QoSify 冲突时拒绝接管 · 写前备份，失败回滚，全程审计'
	]));

	var fldIP = E2('div', {'class':'ns-tc-fld'});
	fldIP.appendChild(E2('label', {}, ['目标 IP（可手动填写，点设备行自动填入）']));
	var ipIn = E2('input', {'class':'ns-in', id:'ntc-ip', type:'text', placeholder:'例如 192.168.1.23', value:t.ip||''});
	ipIn.addEventListener('input', function(){ t.ip = ipIn.value.trim(); });
	fldIP.appendChild(ipIn); limitCard.appendChild(fldIP);

	var fldMode = E2('div', {'class':'ns-tc-fld'});
	fldMode.appendChild(E2('label', {}, ['策略类型']));
	var segMode = E2('div', {'class':'ns-tc-seg'});
	[['temp','临时 · 到期自动撤销'],['long','长期 · 仅手动撤销']].forEach(function(o){
		var b = E2('button', {'class':t.mode===o[0]?'on':''}, [o[1]]);
		b.addEventListener('click', function(){ t.mode=o[0]; t.token=''; t.msg=''; paintTrafficControl(); });
		segMode.appendChild(b);
	});
	fldMode.appendChild(segMode); limitCard.appendChild(fldMode);

	if (t.mode === 'temp') {
		var fldTTL = E2('div', {'class':'ns-tc-fld'});
		fldTTL.appendChild(E2('label', {}, ['有效期']));
		var segTTL = E2('div', {'class':'ns-tc-seg'});
		[[900,'15 分钟'],[1800,'30 分钟'],[3600,'1 小时'],[14400,'4 小时']].forEach(function(o){
			var b = E2('button', {'class':t.ttl===o[0]?'on':''}, [o[1]]);
			b.addEventListener('click', function(){ t.ttl=o[0]; t.token=''; paintTrafficControl(); });
			segTTL.appendChild(b);
		});
		fldTTL.appendChild(segTTL); limitCard.appendChild(fldTTL);
	} else {
		limitCard.appendChild(E2('div', {'class':'ns-hint', style:'margin:-4px 0 12px'}, ['长期策略持续生效，直到手动撤销；不设自动到期。']));
	}

	var rateRow = E2('div', {'class':'ns-tc-fld-row'});
	[['上行限速','up',t.up],['下行限速','down',t.down]].forEach(function(x){
		var f = E2('div', {'class':'ns-tc-fld'});
		f.appendChild(E2('label', {}, [x[0]]));
		var u = E2('div', {'class':'ns-tc-unit'});
		var inp = E2('input', {'class':'ns-in', type:'number', min:'1', max:'1000', value:String(x[2])});
		inp.addEventListener('input', function(){ t[x[1]] = Number(inp.value)||0; t.token=''; });
		u.appendChild(inp); u.appendChild(E2('span', {}, ['Mbps']));
		f.appendChild(u); rateRow.appendChild(f);
	});
	limitCard.appendChild(rateRow);

	var actions = E2('div', {'class':'ns-tc-actions'});
	var ba = E2('button', {'class':'ns-btn primary'}, ['应用限流']);
	ba.addEventListener('click', function(){ tcApply(); });
	actions.appendChild(ba);
	limitCard.appendChild(actions);
	if (t.msg) limitCard.appendChild(tcMsg(t.msg, !!t.msgErr));
	colR.appendChild(limitCard);

	// ===== 左列底部：已生效策略 =====
	var polCard = E2('div', {'class':'ns-card'});
	polCard.appendChild(E2('h3', {}, ['已生效的限流策略', E2('span', {'class':'ns-tag'}, ['临时倒计时自动撤销 · 长期手动撤销'])]));
	if (t.err) polCard.appendChild(tcMsg('读取策略失败：'+t.err, true));
	if (!t.rules.length) {
		polCard.appendChild(E2('div', {'class':'ns-hint'}, ['当前无生效的限流策略（临时与长期都会显示在这里）。']));
	} else {
		t.rules.forEach(function(r){
			var long = r.mode === 'long';
			var p = E2('div', {'class':'ns-tc-policy'+(long?' long':'')});
			p.appendChild(E2('div', {'class':'ico'}, [long?'∞':'↓']));
			var body = E2('div', {'class':'body'});
			var l1 = E2('div', {'class':'l1'});
			l1.appendChild(document.createTextNode(r.ip+' '));
			l1.appendChild(E2('span', {'class':'ns-tc-pill'+(long?' long':'')}, [long?'长期有效':'临时']));
			body.appendChild(l1);
			body.appendChild(E2('div', {'class':'l2'}, [
				'上行 ≤ '+r.up_mbps+' Mbps · 下行 ≤ '+r.down_mbps+' Mbps · qdisc cake + flower/police · 出口 '+(r.iface||'—')
			]));
			p.appendChild(body);
			p.appendChild(E2('div', {'class':'ns-tc-left'+(long?' long':'')}, [long?'长期有效 · 仅手动撤销':tcLeft(r.left)]));
			var rv = E2('button', {'class':'ns-btn warn', style:'padding:4px 9px;font-size:10px'}, ['撤销']);
			rv.addEventListener('click', (function(ip){ return function(){ tcRevokeStart(ip); }; })(r.ip));
			p.appendChild(rv);
			polCard.appendChild(p);
		});
	}
	colL.appendChild(polCard);

	main.appendChild(colL);
	main.appendChild(colR);
	wrap.appendChild(main);
	host.appendChild(wrap);
	// 倒计时每秒刷新（只更新文本，不重绘整页）。
	clearInterval(S.tc.timer);
	S.tc.timer = setInterval(function(){ tcTickCountdown(); }, 1000);
}

// 倒计时：只改 .ns-tc-left 文本，避免整页重绘打断输入。
function tcTickCountdown() {
	if (S.tab !== 'tc') return;
	var cards = S.body.querySelectorAll('.ns-tc-policy');
	var rules = S.tc.rules.slice().sort(function(a,b){ return a.ip < b.ip ? -1 : a.ip > b.ip ? 1 : 0; });
	for (var i=0;i<cards.length;i++) {
		var r = rules[i]; if (!r || r.mode==='long') continue;
		var el = cards[i].querySelector('.ns-tc-left');
		if (el) el.textContent = tcLeft(r.left);
		if (r.left > 0) r.left--;
	}
}

// ---- 全局带宽整形：预览 / 应用 / 回滚（文件 token 两阶段）----
function qosCheck() {
	var q = S.tc.qos;
	if (!q.iface) return '请选择 WAN 出口';
	if (!q.up || !q.down || q.up<1 || q.down<1 || q.up>1000 || q.down>1000) return '总带宽必须在 1-1000 Mbps';
	return '';
}
// 全局带宽整形：一次点击完成「预览取令牌 → 确认写入」，用户无感；后端保留备份/回滚/审计。
function qosApply() {
	var q = S.tc.qos;
	var err = qosCheck();
	if (err) { q.msg=err; q.msgErr=true; paintTrafficControl(); return; }
	q.msg='正在应用全局整形…'; q.msgErr=false; paintTrafficControl();
	RPC.qsta(q.iface, q.up, q.down, q.token||'').then(function(r){
		if (r && r.success && r.need_confirm) {
			q.token = r.confirm_token || '';
			// 静默二次确认：自动带令牌再提交一次，用户无需再点。
			return RPC.qsta(q.iface, q.up, q.down, q.token);
		}
		return r;
	}).then(function(r){
		if (r && r.success && r.applied) {
			q.token=''; q.on=true;
			q.msg='已应用全局整形：↑'+q.up+' ↓'+q.down+' Mbps（备份 '+r.backup+'）。'; q.msgErr=false;
			loadQoS(); paintTrafficControl();
		} else { q.msg=(r && r.error)||'应用失败'; q.msgErr=true; q.token=''; paintTrafficControl(); }
	}).catch(function(e){ q.msg='应用调用失败：'+String(e); q.msgErr=true; q.token=''; paintTrafficControl(); });
}
function qosRollback() {
	var q = S.tc.qos;
	q.msg='正在回滚…'; q.msgErr=false; paintTrafficControl();
	RPC.qstr('', q.token||'').then(function(r){
		if (r && r.success && r.need_confirm) {
			q.token = r.confirm_token || '';
			return RPC.qstr('', q.token);
		}
		return r;
	}).then(function(r){
		if (r && r.success && r.rolled_back) {
			q.token=''; q.on=false;
			q.msg='已回滚到未设限状态，CAKE 继续按流公平运行。'; q.msgErr=false;
			loadQoS(); paintTrafficControl();
		} else { q.msg=(r && r.error)||'回滚失败'; q.msgErr=true; q.token=''; paintTrafficControl(); }
	}).catch(function(e){ q.msg='回滚调用失败：'+String(e); q.msgErr=true; q.token=''; paintTrafficControl(); });
}

// 按 IP 限流：一次点击完成「预览取令牌 → 确认写入」，用户无感。
function tcApply() {
	var t = S.tc;
	if (!isIPv4(t.ip)) { t.msg='请填写合法的目标 IPv4（点设备行自动填入真实 IP，或手动输入）。'; t.msgErr=true; paintTrafficControl(); return; }
	if (!t.up || !t.down || t.up<1 || t.down<1 || t.up>1000 || t.down>1000) { t.msg='限速值必须在 1-1000 Mbps。'; t.msgErr=true; paintTrafficControl(); return; }
	t.msg='正在应用限流…'; t.msgErr=false; paintTrafficControl();
	RPC.ipl_a(t.ip, t.up, t.down, t.mode, t.mode==='temp'?t.ttl:0, t.token||'').then(function(r){
		if (r && r.success && r.need_confirm) {
			t.token = r.confirm_token || '';
			return RPC.ipl_a(t.ip, t.up, t.down, t.mode, t.mode==='temp'?t.ttl:0, t.token);
		}
		return r;
	}).then(function(r){
		if (r && r.success && r.applied) {
			t.token=''; t.msg='已对 '+t.ip+' 应用'+(t.mode==='long'?'长期':'临时')+'限流：↑'+t.up+' ↓'+t.down+' Mbps。'; t.msgErr=false;
			loadIPLimit(); paintTrafficControl();
		} else { t.msg=(r && r.error)||'应用失败'; t.msgErr=true; t.token=''; paintTrafficControl(); }
	}).catch(function(e){ t.msg='应用调用失败：'+String(e); t.msgErr=true; t.token=''; paintTrafficControl(); });
}
function tcRevokeStart(ip) {
	var t = S.tc;
	RPC.ipl_r(ip, t.token||'').then(function(r){
		if (r && r.success && r.need_confirm) {
			t.token = r.confirm_token || '';
			return RPC.ipl_r(ip, t.token);
		}
		return r;
	}).then(function(r){
		if (r && r.success && r.revoked) {
			t.token=''; t.msg='已撤销 '+ip+' 的限流策略。'; t.msgErr=false; loadIPLimit(); paintTrafficControl();
		} else { t.msg=(r&&r.error)||'撤销失败'; t.msgErr=true; t.token=''; paintTrafficControl(); }
	}).catch(function(e){ t.msg='撤销调用失败：'+String(e); t.msgErr=true; t.token=''; paintTrafficControl(); });
}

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
	((S.flow || {}).nodes || []).forEach(function(n){ if (n.kind === 'device' && n.filter_key && !devs.some(function(d){return d[0]===n.filter_key;})) devs.push([n.filter_key, n.filter_key]); });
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
	reset.addEventListener('click', function(){ S.filters = {}; S.page = 1; S.drillNote = ''; paintBody(); refreshQuery(); });
	bar.appendChild(reset);
	bar.appendChild(E2('span', {'class':'ns-hint'}, ['命中 ' + esc(String(q.total || 0)) + ' 条连接事件 · 表格与三张图共用同一份 query 结果']));
	if (S.drillNote) bar.appendChild(E2('span', {'class':'ns-hint'}, [' · ' + esc(S.drillNote) + '（点「重置」清除）']));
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
	if (!S.ready.query) tc.appendChild(E2('div', {'class':'ns-hint'}, ['正在读取连接事件…']));
	else if (!rows.length) tc.appendChild(E2('div', {'class':'ns-hint'}, ['当前筛选无数据']));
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

/* ---------------- 初始化向导（引导式） ---------------- */
var WIZ_STEPS = ['环境检测','模式判定','能力开关','参数与认证','写入配置'];
var WIZ_TIPS = [
	'逐项确认本机能力；失败项会显示具体原因，不影响继续',
	'按检测结果推荐模式，可强制指定，理由逐条可见',
	'按需打开采集、日志、脱敏等能力开关',
	'设置采集频率、保留期、配额、排除规则与 API 认证',
	'汇总并写入配置；写入后自动进入「总览」首页'
];

function paintWizard() {
	S.body.innerHTML = '';
	var card = E2('div', {'class':'ns-card'});
	card.appendChild(E2('h3', {}, ['初始化向导 · 一次配置过程']));
	card.appendChild(E2('div', {'class':'ns-hint', style:'margin-bottom:10px'}, ['检测 → 模式判定 → 能力开关 → 参数与认证 → 写入配置。结果落到「设置」页，之后可随时单独调整；可重复执行（覆盖式写入）。']));
	var step = S.wiz.step;
	card.appendChild(E2('div', {'class':'ns-guide'}, [
		E2('b', {}, ['第 ' + step + '/5 步 · ' + WIZ_STEPS[step-1]]),
		E2('span', {}, [WIZ_TIPS[step-1] + (step < 5 ? ' · 下一步：' + WIZ_STEPS[step] : '')])
	]));
	var steps = E2('div', {'class':'ns-steps'});
	WIZ_STEPS.forEach(function(t,i){
		var n = i + 1;
		var done = n < step || (n === 5 && S.wiz.done);
		var el = E2('div', {'class':'ns-step' + (n === step ? ' on' : '') + (done ? ' done' : '')},
			[(done ? '✓ ' : '') + n + ' ' + t]);
		el.addEventListener('click', function(){ S.wiz.step = n; paintWizard(); });
		steps.appendChild(el);
	});
	card.appendChild(steps);
	var c = E2('div', {}); card.appendChild(c);
	S.body.appendChild(card);
	if (step === 1) wizardDetect(c);
	else if (step === 2) wizardMode(c);
	else if (step === 3) wizardCaps(c);
	else if (step === 4) wizardParams(c);
	else wizardApply(c);
	var nav = E2('div', {'class':'ns-nav'});
	var prev = E2('button', {'class':'ns-btn'}, ['← 上一步']); prev.disabled = step <= 1;
	prev.addEventListener('click', function(){ S.wiz.step--; paintWizard(); });
	var tip = E2('div', {'class':'ns-nav-tip'},
		[step < 5 ? '点上方步骤可直接跳转' : (S.wiz.done ? '已完成，点右侧进入总览' : '首次点击生成确认令牌，再点一次完成写入')]);
	var nextLabel = step === 5
		? (S.wiz.done ? '完成 → 总览首页' : (S.wiz.token ? '确认并进入总览 →' : '生成确认令牌 →'))
		: '下一步：' + (step+1) + ' ' + WIZ_STEPS[step] + ' →';
	var next = E2('button', {'class':'ns-btn primary'}, [nextLabel]);
	next.addEventListener('click', function(){
		if (step !== 5) { S.wiz.step++; paintWizard(); return; }
		if (S.wiz.done) { finishWizard(); return; }
		if (S.wiz.apply) S.wiz.apply();
	});
	nav.appendChild(prev); nav.appendChild(tip); nav.appendChild(next);
	card.appendChild(nav);
}

function wizardDetect(c) {
	var d = S.wiz.detect || S.detect;
	var rd = E2('button', {'class':'ns-btn'}, ['重新检测']);
	rd.addEventListener('click', function(){ S.wiz.detect = null; S.ready.detect = false; loadDetect(1); });
	c.appendChild(rd);
	if (!S.ready.detect && !(d.checks || []).length) {
		var w = E2('div', {'class':'ns-wait'}, [
			E2('span', {'class':'ns-spin'}, []),
			E2('b', {}, ['正在检测本机能力（约 5–10 秒）']),
			E2('div', {'class':'ns-hint'}, ['九项只读探测：UCI / ubus / HTTP / proc。结果只影响模式判定与降级理由，不影响继续配置；可直接点右下角「下一步」。'])
		]);
		c.appendChild(w);
		for (var i = 0; i < 6; i++) c.appendChild(E2('div', {'class':'ns-skel', style:'margin:6px 0;height:18px'}));
	} else {
		c.appendChild(E2('div', {'class':'ns-hint', style:'margin:8px 0'}, ['逐项探测本机能力；每项标明数据源与影响。WAN 行为动态枚举结果，不提供固定 1↔2 切换。']));
	}
	if (d.error) c.appendChild(E2('div', {'class':'ns-banner'}, ['检测失败：' + esc(d.error)]));
	(d.checks || []).forEach(function(k){
		var r = E2('div', {'class':'ns-check'});
		r.appendChild(E2('div', {}, [esc(CHECK_DESC[k.id] || k.id), E2('div', {'class':'src'}, [esc(k.source || '')])]));
		r.appendChild(E2('div', {style:'color:'+(k.on?'#2DD4FF':'#FF7A29')},
			[k.id === 'wan' ? (k.on ? (k.meta || 0) + ' 个 WAN 出口' : '枚举失败') : (k.on ? '可用' : '未启用')]));
		var imp = E2('div', {'class':'ns-hint'}, [esc(k.impact || '')]);
		if (typeof k.meta === 'string' && k.meta !== '' && (!k.on || k.id === 'nlbw'))
			imp.appendChild(E2('div', {style:'color:'+(k.on?'#7E8CA0':'#FF7A29')},
				[(k.on ? '' : '原因：') + esc(k.meta)]));
		r.appendChild(imp);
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
	if (!(d.reasons || []).length) rs.appendChild(E2('div', {'class':'ns-hint'}, ['检测仍在后台进行，理由稍后自动填入。']));
	c.appendChild(rs);
}

function wizardCaps(c) {
	CAPS.forEach(function(cap){
		var k = cap[0], dis = false;
		var r = E2('div', {'class':'ns-check'});
		r.appendChild(E2('div', {}, [esc(cap[1])]));
		r.appendChild(E2('div', {'class':'src'}, [dis ? '未开放' : '可覆盖']));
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

function finishWizard() {
	S.wiz.done = true;
	S.wiz.rerun = false;
	S.wiz.token = '';
	S.wizSaveMsg = '';
	setTab('overview');
	loadFlow();
}

function wizardApply(c) {
	var d = S.wiz.detect || S.detect;
	c.appendChild(E2('div', {'class':'ns-hint', style:'margin:4px 0 10px'},
		['最后一步：核对下方汇总并写入。首次点击生成确认令牌，再点一次完成；完成后自动进入「总览」，向导入口会收起。']));
	var det = E2('div', {'class':'ns-detail'});
	[
		'模式：' + esc(S.wiz.mode) + '（检测推荐 ' + esc(d.detected_mode || d.mode || '—') + '）',
		'分区：' + (d.part_ready ? 'ready，允许 7 天日志落盘' : '未 ready，仅内存环形 24h，禁止写 overlay'),
		'写入字段：' + Object.keys(S.wiz.patch).length + ' 项',
		'写入后：置 wizard_done=1 与 wizard_at，采集器下一轮热生效，自动进入「总览」首页'
	].forEach(function(line){ det.appendChild(E2('div', {}, [line])); });
	c.appendChild(det);
	var row = E2('div', {style:'margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap'});
	var btn = E2('button', {'class':'ns-btn primary'},
		[S.wiz.done ? '重新写入配置' : (S.wiz.token ? '确认写入配置' : '完成初始化并进入总览')]);
	var go = E2('button', {'class':'ns-btn'}, ['进入总览首页 →']);
	if (!S.wiz.done) go.style.display = 'none';
	go.addEventListener('click', function(){ finishWizard(); });
	row.appendChild(btn); row.appendChild(go); c.appendChild(row);
	var out = E2('div', {'class':'ns-hint', style:'margin-top:8px'}); c.appendChild(out);
	S.wizSaveMsg = S.wizSaveMsg || '';
	out.textContent = S.wizSaveMsg ||
		(S.wiz.done ? '向导已完成；所有设置项在「设置」里可随时调整。'
		 : ('待写 ' + Object.keys(S.wiz.patch).length + ' 项配置；首次点击生成确认令牌，再次点击完成写入。'));
	function say(msg) { S.wizSaveMsg = msg; out.textContent = msg; }
	S.wiz.apply = function(){
		if (S.wiz.busy) return;
		S.wiz.busy = true;
		var payload = { patch: S.wiz.patch };
		return RPC.wizard(S.wiz.token, payload).then(function(r){
			if (r && r.need_confirm) {
				S.wiz.token = r.confirm_token;
				say('已生成确认令牌，再次点击完成写入（5 分钟内有效）：' + (r.preview ? Object.keys(r.preview).length + ' 项待写' : ''));
				paintWizard(); return;
			}
			if (r && r.success) {
				S.wiz.token = '';
				say(r.note || '向导配置已写入；采集器下一轮热生效。');
				refreshCfg().then(function(){ finishWizard(); });
			} else say('写入失败：' + esc((r && r.error) || '未知错误'));
		}).catch(function(e){ say('写入失败：' + String(e)); })
		  .then(function(){ S.wiz.busy = false; });
	};
	btn.addEventListener('click', function(){ S.wiz.apply(); });
}

/* ---------------- 配置 ---------------- */
function paintConfig() {
	S.body.innerHTML = '';
	S.body.appendChild(E2('div', {'class':'ns-note'}, ['模式 ' + esc(S.cfg.mode || 'auto') + '（检测 ' + esc(S.cfg.detected_mode || '—') + '） · 采集器 ' + esc(S.status.collector || '—') + ' · 分区 ' + esc(S.status.partition || '—') + ' · 出口 ' + esc(String(S.status.wan_count || 0)) + ' 个 · 版本 ' + esc(S.cfg.version || '')]));
	var grid = E2('div', {'class':'ns-cfg-grid'});
	var ca = E2('div', {'class':'ns-card cfg'});
	ca.appendChild(E2('h4', {}, ['运行参数 · 接口与凭据']));
	var split = E2('div', {'class':'ns-split'});
	var segs = [['freq','采集频率',[['1','1s'],['2','2s'],['5','5s']]],
		['keep','日志保留',[['24','24h'],['72','3d'],['168','7d']]],
		['refresh','面板刷新',[['1','1s'],['3','3s'],['10','10s']]],
		['gran','时间轴粒度',[['hour','小时'],['10min','10 分钟']]],
		['timeout','API 超时',[['1','1s'],['3','3s'],['5','5s']]],
		['density','信息密度',[['normal','标准'],['compact','紧凑']]]];
	S.patch = S.patch || {};
	var sg = E2('div', {'class':'ns-segs'});
	segs.forEach(function(s){
		var w = E2('div', {'class':'ns-seg'}); w.appendChild(E2('label', {}, [s[1]]));
		var row = E2('div', {'class':'row'});
		var cur = String(S.patch[s[0]] != null ? S.patch[s[0]] : (S.cfg[s[0]] || s[2][0][0]));
		s[2].forEach(function(o){
			var b = E2('button', {'class':'ns-btn'+(cur === o[0] ? ' on' : '')}, [o[1]]);
			b.addEventListener('click', function(){ S.patch[s[0]] = o[0]; paintConfig(); });
			row.appendChild(b);
		});
		w.appendChild(row); sg.appendChild(w);
	});
	var pl = E2('div', {'class':'ns-pane'}); pl.appendChild(sg); split.appendChild(pl);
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
	var pr = E2('div', {'class':'ns-pane'}); pr.appendChild(f); split.appendChild(pr);
	ca.appendChild(split);
	ca.appendChild(E2('div', {'class':'ns-hint', style:'margin-top:12px'}, ['凭据：' + (S.cfg.secret_set ? '已自动读取（明文不进 UCI 副本 / DOM / 日志）' : '未读取到') + ' · 只读白名单：' + esc((S.cfg.api_readonly || []).join(' / '))]));
	grid.appendChild(ca);
	var cb = E2('div', {'class':'ns-card cfg'});
	cb.appendChild(E2('h4', {}, ['能力开关']));
	var caps = E2('div', {'class':'ns-caps'});
	CAPS.forEach(function(cap){
		var k = cap[0], dis = false;
		var r = E2('div', {'class':'ns-cap'});
		var tx = E2('div', {'class':'tx'});
		tx.appendChild(E2('div', {'class':'nm'}, [esc(cap[1])]));
		tx.appendChild(E2('div', {'class':'ds'}, [esc(cap[2])]));
		r.appendChild(tx);
		var on = S.patch[k] != null ? S.patch[k] == 1 : S.cfg[k] == 1;
		var sw = E2('div', {'class':'ns-sw'+(on?' on':'')+(dis?' dis':'')}, [E2('i', {})]);
		if (!dis) sw.addEventListener('click', function(){ S.patch[k] = on ? 0 : 1; paintConfig(); });
		r.appendChild(E2('span', {'class':'tag'}, [dis ? '未开放' : '']));
		r.appendChild(sw); caps.appendChild(r);
	});
	var pc = E2('div', {'class':'ns-pane'}); pc.appendChild(caps); cb.appendChild(pc);
	grid.appendChild(cb);
	S.body.appendChild(grid);
	var save = E2('button', {'class':'ns-btn primary'}, ['应用配置']);
	var out = E2('div', {'class':'ns-hint msg'});
	S.cfgToken = S.cfgToken || '';
	S.cfgSaveMsg = S.cfgSaveMsg || '';
	var dirty = Object.keys(S.patch || {}).length;
	save.disabled = dirty === 0 && S.cfgToken === '';
	if (dirty) S.cfgSaveMsg = '';
	if (save.disabled && !S.cfgSaveMsg) S.cfgSaveMsg = '当前没有待保存的更改；改动任意参数后再点「应用配置」。';
	out.textContent = S.cfgSaveMsg;
	function say(msg) { S.cfgSaveMsg = msg; out.textContent = msg; }
	save.addEventListener('click', function(){
		RPC.set(S.cfgToken, S.patch).then(function(r){
			if (r && r.need_confirm) {
				S.cfgToken = r.confirm_token;
				say('已生成确认令牌，再次点击完成写入（5 分钟内有效）：' + (r.preview ? Object.keys(r.preview).length + ' 项待写' : ''));
				save.textContent = '确认应用配置'; return;
			}
			if (r && r.success) {
				S.cfgToken = ''; S.patch = {};
				save.textContent = '应用配置';
				say(r.note || ('已应用 ' + (r.applied || 0) + ' 项配置；采集器下一轮热生效。'));
				refreshCfg(); loadStatus();
			} else say('失败：' + esc((r && r.error) || '未知错误'));
		}).catch(function(e){ say('失败：' + String(e)); });
	});
	var again = E2('button', {'class':'ns-btn'}, ['重新运行初始化向导']);
	again.addEventListener('click', function(){ S.wiz.step = 1; S.wiz.done = false; S.wiz.rerun = true; S.wiz.token = ''; S.wiz.patch = {}; S.wizSaveMsg = ''; setTab('wizard'); });
	var acts = E2('div', {'class':'ns-actions ns-cfg-foot'});
	acts.appendChild(save); acts.appendChild(again); acts.appendChild(out);
	acts.appendChild(E2('div', {'class':'ns-foot-note'}, ['写操作（全局带宽整形 / 按 IP 限流）在「流量调度」页直接设置，自动备份、失败回滚、全程审计；写权限由 MCP 独立令牌白名单控制。全员上网行为日志，只存本地不上传；管理员应告知成员。']));
	S.body.appendChild(acts);
}

/* ---------------- 入口 ----------------
 * 不在 load() 里 Promise.all：LuCI 会一直转圈直到 load 结束（真机能力检测约 9s）。
 * render 立即返回骨架，bootstrap 在后台逐项填充。
 * handleSave* 置空：LuCI View.addFooter() 会为每个视图追加「保存并应用/保存/重置」，
 * 本视图没有 .cbi-map，那排按钮只会误触 ui.changes.apply()/revert()，与插件自己的二次确认冲突。
 */
return view.extend({
	load: function() {},
	handleSave: null,
	handleSaveApply: null,
	handleReset: null,
	render: function() {
		var root = shell();
		paintBody();
		bootstrap();
		return root;
	}
});
