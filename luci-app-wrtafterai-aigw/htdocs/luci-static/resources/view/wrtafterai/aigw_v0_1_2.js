'use strict';
'require view';
'require rpc';
'require ui';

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

let host, timer = null;
let state = null;
let candidates = [];

const PHASE1 = ['Docker 就绪', '独立数据分区', '端口与密钥', '部署完成'];
const PHASE2 = ['访问地址', '接入自检', '交付链接'];
const MANUAL = {
	no_docker: ['阶段一 · 环境检查', 'Docker 是本固件的编译依赖，随完整版固件内置。当前镜像未包含时，本页面不会执行 apk add——请保留编译包或换用完整版固件。'],
	docker_down: ['阶段一 · 环境检查', 'Docker 已内置但守护进程未就绪。点「启动 Docker」只会重启 dockerd，不会改动网络、防火墙或其它服务。'],
	need_storage: ['阶段一 · 数据分区', '固件的 4G 系统分区只给基础系统与 apk。镜像、数据库和日志必须放在独立分区。若首次启动未自动建好 /mnt/data，请优先点「检查并自动创建 /mnt/data」；只有系统盘没有尾部空闲空间时，才手动选择另一块 ≥8G 的空闲分区。'],
	need_deploy: ['阶段一 · 部署', '设置仅监听 LAN 的端口与官方镜像；会话密钥自动生成并以 0600 保存在独立分区。上游模型 API Key 不在本页填写，部署完成后到网关后台加。'],
	busy: ['进行中', '拉取镜像、启动容器、健康检查。任一步失败自动删除新容器并恢复原容器，watchdog 超时兜底回滚；期间请勿断电。'],
	failed: ['失败与回滚', '上一次操作已自动回滚，路由器网络与其它服务不受影响。可查看原因后重试，或手动回滚未完成事务。'],
	access_setup: ['阶段二 · 配置访问地址', '网关容器已经在跑。这一步决定客户端用什么网页地址访问它：默认用 LAN IP:端口，可选让系统 dnsmasq 解析一个好记的主机名。所有改动都在向导里完成，不需要跳到别的菜单。'],
	ready: ['已交付', '网关已就绪，下面是给客户端用的地址。把 OpenAI 兼容 Base URL 指向它，请求经过网关后才有真实的 Token 用量与成本数据。']
};

function notify(msg, type) {
	ui.addTimeLimitedNotification(null, [E('p', {}, msg)], 6000, type || 'info');
}

function copyText(text) {
	if (navigator.clipboard && window.isSecureContext) {
		navigator.clipboard.writeText(text)
			.then(() => notify('已复制到剪贴板'))
			.catch(() => notify('复制失败，请手动选择文本', 'error'));
		return;
	}
	let ta = E('textarea', { 'readonly': 'readonly', 'style': 'position:absolute;left:-9999px' }, text);
	document.body.appendChild(ta);
	ta.select();
	try { document.execCommand('copy'); notify('已复制到剪贴板'); }
	catch (e) { notify('复制失败，请手动选择文本', 'error'); }
	document.body.removeChild(ta);
}

function kv(label, value) {
	return E('div', { 'class': 'cbi-value' }, [
		E('label', { 'class': 'cbi-value-title' }, label),
		E('div', { 'class': 'cbi-value-field' }, value)
	]);
}

function btn(text, primary, fn) {
	return E('button', {
		'class': 'btn' + (primary ? ' btn-primary' : ''),
		'type': 'button',
		'click': fn
	}, text);
}

function appendNodes(parent, children) {
	if (children == null)
		return parent;
	if (Array.isArray(children)) {
		for (let child of children)
			appendNodes(parent, child);
		return parent;
	}
	parent.appendChild(children instanceof Node ? children : document.createTextNode(String(children)));
	return parent;
}

function section(title, children) {
	let box = E('div', { 'class': 'cbi-section' });
	box.appendChild(E('h3', {}, title));
	return appendNodes(box, children);
}

function stageIndex(stage) {
	return { 'no_docker': 0, 'docker_down': 0, 'need_storage': 1,
		'need_deploy': 2, 'busy': 3, 'failed': 3,
		'access_setup': 3, 'ready': 3 }[stage] || 0;
}

function stepsRow(stages, done, phaseLabel) {
	var row = E('div', { 'style': 'margin-bottom:14px' });
	row.appendChild(E('div', {
		'style': 'font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:var(--hub-faint,#888);margin-bottom:6px'
	}, phaseLabel));
	var line = E('div', { 'style': 'display:flex;gap:6px;flex-wrap:wrap' });
	for (var i = 0; i < stages.length; i++) {
		var ok = i < done;
		var cur = i === done;
		line.appendChild(E('span', {
			'style': 'padding:4px 10px;border-radius:12px;font-size:12px;' +
				'background:' + (ok ? 'rgba(45,212,255,.14)' : (cur ? 'rgba(255,122,41,.10)' : 'rgba(127,127,127,.10)')) + ';' +
				'border:1px solid ' + (ok ? 'rgba(45,212,255,.45)' : (cur ? 'rgba(255,122,41,.45)' : 'rgba(127,127,127,.22)'))
		}, (ok ? '✓ ' : '') + stages[i]));
	}
	row.appendChild(line);
	return row;
}

function progressBar() {
	var idx = stageIndex(state.stage);
	var wrap = E('div', { 'style': 'margin-bottom:16px' });
	wrap.appendChild(stepsRow(PHASE1, idx, '阶段一 · 完成 Docker 部署'));
	wrap.appendChild(stepsRow(PHASE2, state.stage === 'access_setup' ? 0 : (state.stage === 'ready' ? PHASE2.length : 0), '阶段二 · 配置可访问地址'));
	return wrap;
}

function manualCard() {
	var m = MANUAL[state.stage] || ['说明', state.error || '按下方步骤操作即可。'];
	var box = E('details', {
		'class': 'cbi-section', 'open': 'open', 'style': 'margin-bottom:14px'
	});
	box.appendChild(E('summary', {
		'style': 'cursor:pointer;font-weight:600'
	}, '操作手册：' + m[0]));
	box.appendChild(E('p', {
		'class': 'cbi-section-descr', 'style': 'margin-top:10px;line-height:1.9'
	}, m[1]));
	if (state.stage === 'need_storage') {
		box.appendChild(E('ol', { 'style': 'line-height:1.9;padding-left:22px;margin:10px 0' }, [
			E('li', {}, '先看下方「当前状态」中的 Docker 数据目录。若显示 /mnt/data/docker，说明分区已经就绪，可直接进入下一步。'),
			E('li', {}, '若仍显示 /opt/docker，先点本页的「检查并自动创建 /mnt/data」。它只会使用系统盘尾部未分配空间，不会删除已有分区。'),
			E('li', {}, '若提示没有空闲空间，请接上一块 ≥8G 的空闲硬盘/U盘后刷新；或在另一块磁盘上留出 ≥8G 未分配空间，再回到本页选择。'),
			E('li', {}, '不要格式化或删除 4G 系统分区、/boot 分区；它们由固件使用。')
		]));
		box.appendChild(E('p', { 'class': 'cbi-section-descr' }, [
			'需要查看磁盘布局时打开 ',
			E('a', {
				'href': '/cgi-bin/luci/admin/system/diskman',
				'target': '_blank'
			}, '系统 → 磁盘管理'),
			'。本向导会自动完成格式化、挂载、fstab 与 Docker 数据目录设置。'
		]));
	}
	return box;
}

function confirmDialog(title, lines, onConfirm) {
	ui.showModal(title, [
		E('p', {}, '以下内容将在本机执行，请先确认：'),
		E('ul', { 'style': 'line-height:1.8' }, (lines || []).map(l => E('li', {}, l))),
		E('p', {}, '失败会自动回滚，不影响路由器网络与其他服务。'),
		E('div', { 'class': 'right' }, [
			btn('取消', false, () => ui.hideModal()),
			' ',
			btn('确认执行', true, () => { ui.hideModal(); onConfirm(); })
		])
	]);
}

function previewAndRun(kind, args, runFn) {
	callPreview(kind, args.dev || '', args.fstype || '', args.mount || '').then(res => {
		if (!res || !res.success) { notify((res && res.error) || '预览失败', 'error'); return; }
		confirmDialog('确认操作', res.lines, () => runFn(res.confirm_token));
	}).catch(e => notify(String(e), 'error'));
}

function refresh() {
	return Promise.all([
		L.resolveDefault(callStatus(), {}),
		L.resolveDefault(callCandidates(), { candidates: [] })
	]).then(data => {
		state = data[0];
		candidates = (data[1] && data[1].candidates) || [];
		if (!state || !state.success) state = { success: false, stage: 'no_docker', error: '后端不可用' };
		if (host) {
			host.innerHTML = '';
			host.appendChild(renderBody());
		}
		if (state.stage === 'busy') {
			if (!timer) timer = setInterval(refresh, 2500);
		} else if (timer) {
			clearInterval(timer); timer = null;
		}
	}).catch(e => { if (host) host.appendChild(E('p', {}, String(e))); });
}

function renderNoDocker() {
	return section('Docker 未内置', [
		E('p', { 'class': 'cbi-section-descr' },
			'Docker 是本固件的编译依赖，不是运行时安装的软件包。当前镜像未包含 docker / dockerd / luci-app-dockerman。'),
		E('p', {}, '请在自定义编译时保留这些包（默认已选中），或使用完整版固件；本页面不会执行 apk add，避免影响路由器运行。')
	]);
}

function renderDockerDown() {
	return section('Docker 未运行', [
		E('p', { 'class': 'cbi-section-descr' }, 'Docker 已内置但守护进程未就绪，通常由数据目录配置或资源不足引起。'),
		btn('启动 Docker', true, () => {
			callDockerUp().then(res => {
				if (res && res.success) { notify('Docker 已重启'); setTimeout(refresh, 1500); }
				else notify((res && res.error) || '启动失败', 'error');
			}).catch(e => notify(String(e), 'error'));
		})
	]);
}

function renderStorage() {
	let devSel = E('select', { 'class': 'cbi-input-select' });
	if (!candidates.length) {
		devSel.appendChild(E('option', { 'value': '' }, '未找到可用空闲分区（≥8G），可先尝试自动创建'));
	} else {
		devSel.appendChild(E('option', { 'value': '' }, '请选择空闲分区'));
		for (let c of candidates)
			devSel.appendChild(E('option', { 'value': c.dev },
				c.dev + '  ' + (c.size || '?') + '  现有格式 ' + (c.fstype || 'none')));
	}
	let fsSel = E('select', { 'class': 'cbi-input-select' }, [
		E('option', { 'value': 'f2fs', 'selected': 'selected' }, 'f2fs（闪存推荐）'),
		E('option', { 'value': 'ext4' }, 'ext4（通用）')
	]);
	let mountInput = E('input', {
		'type': 'text', 'class': 'cbi-input-text', 'value': state.data_mount || '/mnt/data'
	});

	function autoCreate() {
		previewAndRun('auto_storage', {}, token => {
			callAutoStorage(token).then(res => {
				if (!res || !res.success) { notify((res && res.error) || '自动创建失败', 'error'); return; }
				notify('数据分区已就绪，正在刷新状态', 'info');
				setTimeout(refresh, 1200);
			}).catch(e => notify(String(e), 'error'));
		});
	}

	return section('第一步：给 Docker 一个独立数据分区', [
		E('p', { 'class': 'cbi-section-descr', 'style': 'line-height:1.9' },
			'当前 Docker 数据目录：' + (state.docker_data_root || '?') +
			'（' + (state.data_on_overlay ? '仍在 4G 系统分区，必须迁移' : '已在独立分区') + '）。' +
			'镜像、数据库和日志不能放在 4G 系统分区。'),
		E('p', { 'style': 'margin:12px 0' }, [
			btn('检查并自动创建 /mnt/data', true, autoCreate),
			' ',
			btn('重新检测', false, () => refresh())
		]),
		E('p', { 'class': 'cbi-section-descr' },
			'自动创建只使用系统盘尾部未分配空间；已有分区会被保留。若没有未分配空间，使用下方手动方式。'),
		E('h4', { 'style': 'margin:14px 0 8px' }, '手动选择空闲分区'),
		kv('空闲分区', devSel),
		kv('文件系统', fsSel),
		kv('挂载点', mountInput),
		E('p', { 'style': 'margin:12px 0' },
			btn('预览并配置所选分区', false, () => {
				if (!devSel.value) { notify('请先选择一块空闲分区', 'error'); return; }
				previewAndRun('storage', {
					dev: devSel.value, fstype: fsSel.value, mount: mountInput.value.trim()
				}, token => {
					callStorage(token, devSel.value, fsSel.value, mountInput.value.trim()).then(res => {
						if (!res || !res.success) { notify((res && res.error) || '配置失败', 'error'); return; }
						notify('已开始配置，请稍候', 'info');
						setTimeout(refresh, 1200);
					}).catch(e => notify(String(e), 'error'));
				});
			})),
		E('p', { 'class': 'cbi-section-descr' },
			'此操作只影响 fstab 与 dockerd 配置，不修改网络与防火墙。所选分区会被格式化，务必确认没有需要保留的数据。')
	]);
}

function renderDeploy() {
	let portInput = E('input', {
		'type': 'text', 'class': 'cbi-input-text', 'value': state.port || '3000'
	});
	let ipInput = E('input', {
		'type': 'text', 'class': 'cbi-input-text', 'value': state.listen_ip || '',
		'placeholder': '留空自动使用 LAN 地址'
	});
	let imageInput = E('input', {
		'type': 'text', 'class': 'cbi-input-text', 'value': state.image || ''
	});
	let hostInput = E('input', {
		'type': 'text', 'class': 'cbi-input-text', 'value': state.hostname || '',
		'placeholder': '留空用 IP 访问，如 ai 则 http://ai:3000'
	});
	return section('阶段一 · 端口、镜像与密钥', [
		E('p', { 'class': 'cbi-section-descr' },
			'网关只监听 LAN 地址，不会向 WAN 开放。会话密钥自动生成并以 0600 保存在独立数据分区；上游模型服务商的 API Key 请在部署完成后的网关后台填写，本页不代存。\n'
			+'可选主机名会写入系统 dnsmasq 的本地解析（如填 ai，则局域网内可用 http://ai:端口 访问），留空则只用 IP。'),
		kv('监听 IP', ipInput),
		kv('端口', portInput),
		kv('New API 镜像', imageInput),
		kv('可选主机名', hostInput),
		E('p', { 'style': 'margin:12px 0' }, [
			btn('保存设置', false, () => {
				callSave(portInput.value.trim(), imageInput.value.trim(), ipInput.value.trim(), hostInput.value.trim()).then(res => {
					if (!res || !res.success) { notify((res && res.error) || '保存失败', 'error'); return; }
					notify('设置已保存'); refresh();
				}).catch(e => notify(String(e), 'error'));
			}),
			' ',
			btn('预览并部署', true, () => {
				callSave(portInput.value.trim(), imageInput.value.trim(), ipInput.value.trim(), hostInput.value.trim())
					.then(res => {
						if (!res || !res.success) { notify((res && res.error) || '设置无效', 'error'); return Promise.reject('invalid'); }
						return previewAndRun('deploy', {}, token => {
							callDeploy(token).then(r => {
								if (!r || !r.success) { notify((r && r.error) || '部署失败', 'error'); return; }
								notify('已开始部署，进度会自动刷新', 'info');
								setTimeout(refresh, 1200);
							}).catch(e => notify(String(e), 'error'));
						});
					})
					.catch(e => { if (e !== 'invalid') notify(String(e), 'error'); });
			})
		]),
		E('p', { 'class': 'cbi-section-descr' },
			'部署会拉取镜像、启动容器并做健康检查；任一步失败自动删除新容器并恢复原容器，watchdog 也会在超时后兜底回滚。')
	]);
}

function renderBusy() {
	let labels = {
		queued: '排队中', formatting: '正在格式化独立分区', mounting: '正在挂载分区',
		restarting_docker: '正在重启 Docker', pulling: '正在拉取镜像',
		starting: '正在启动容器', health_check: '正在健康检查', rollback: '正在回滚'
	};
	return section('正在处理', [
		E('p', {}, labels[state.job_stage] || (state.job_stage || '请稍候') + '…'),
		E('p', { 'class': 'cbi-section-descr' }, '页面会自动刷新；期间不要关闭电源。失败会自动回滚。')
	]);
}

function renderFailed() {
	return section('上一次操作失败', [
		E('p', {}, state.job_error || '未知错误，已自动回滚。'),
		E('p', { 'style': 'margin:12px 0' }, [
			btn('回滚未完成事务', false, () => {
				previewAndRun('rollback', {}, token => {
					callRollback(token).then(() => setTimeout(refresh, 1200)).catch(e => notify(String(e), 'error'));
				});
			}),
			' ',
			btn('重新检查', true, () => refresh())
		])
	]);
}

function renderAccess() {
	var ipInput = E('input', {
		'type': 'text', 'class': 'cbi-input-text', 'value': state.listen_ip || '',
		'placeholder': '留空自动使用 LAN 地址'
	});
	var portInput = E('input', {
		'type': 'text', 'class': 'cbi-input-text', 'value': state.port || '3000'
	});
	var hostInput = E('input', {
		'type': 'text', 'class': 'cbi-input-text', 'value': state.hostname || '',
		'placeholder': '留空用 IP 访问，如 ai 则 http://ai:3000'
	});
	var result = E('div', { 'style': 'margin-top:12px' });

	function runCheck() {
		result.innerHTML = '';
		callAccessCheck().then(res => {
			if (!res || !res.success) { notify((res && res.error) || '自检失败', 'error'); return; }
			var lines = [
				'端口监听：' + (res.listen_ok ? '正常' : '未监听'),
				'本机 HTTP：' + (res.http_ok ? '返回 200' : '未通过'),
				'Base URL：' + (res.base_url || '-'),
				'管理后台：' + (res.admin_url || '-')
			];
			if (res.host) lines.push('主机名地址：http://' + res.host + ':' + portInput.value.trim());
			result.appendChild(E('div', { 'class': 'cbi-section-descr', 'style': 'line-height:1.9' },
				lines.map(x => E('div', {}, x))));
			if (res.listen_ok && res.http_ok) {
				result.appendChild(E('p', { 'style': 'margin-top:10px' },
					btn('确认并生成交付链接', true, () => {
						callAccessDone().then(r => {
							if (!r || !r.success) { notify((r && r.error) || '保存失败', 'error'); return; }
							notify('接入已确认'); setTimeout(refresh, 800);
						}).catch(e => notify(String(e), 'error'));
					})));
			} else {
				result.appendChild(E('p', { 'class': 'cbi-section-descr' },
					'自检未通过时先确认容器在运行、端口未被占用；LAN 内网访问默认全开，通常不需要改防火墙。'));
			}
		}).catch(e => notify(String(e), 'error'));
	}

	return [
		section('阶段二 · 配置可访问地址', [
			E('p', { 'class': 'cbi-section-descr' },
				'网关已经在 LAN 内运行。确认客户端用什么地址打开它：默认 http://LAN地址:端口；可选填一个主机名，由系统 dnsmasq 解析到本机，局域网内输入 http://主机名:端口 即可。'),
			kv('访问 IP', ipInput),
			kv('端口', portInput),
			kv('可选主机名', hostInput),
			E('p', { 'style': 'margin:12px 0' }, [
				btn('保存地址设置', false, () => {
					callSave(portInput.value.trim(), '', ipInput.value.trim(), hostInput.value.trim()).then(res => {
						if (!res || !res.success) { notify((res && res.error) || '保存失败', 'error'); return; }
						notify('地址已保存；如改了端口需重新部署以生效'); setTimeout(refresh, 800);
					}).catch(e => notify(String(e), 'error'));
				}),
				' ',
				btn('自检并生成链接', true, runCheck)
			]),
			result
		])
	];
}

function renderReady() {
	var ip = state.listen_ip || '';
	var port = state.port || '3000';
	var base = state.base_url || ('http://' + ip + ':' + port + '/v1');
	var admin = state.admin_url || ('http://' + ip + ':' + port);
	var children = [
		E('p', { 'class': 'cbi-section-descr' },
			'把客户端的 OpenAI 兼容 Base URL 指向下面地址，请求经过网关后才有真实的 Token 用量与成本数据。管理后台用于添加渠道、上游 API Key 与受控子令牌。'),
		kv('统一 Base URL', E('div', {}, [
			E('code', {}, base), ' ', btn('复制', false, () => copyText(base))
		])),
		kv('管理后台', E('div', {}, [
			E('a', { 'href': admin, 'target': '_blank' }, admin),
			' ', btn('复制', false, () => copyText(admin))
		]))
	];
	if (state.hostname)
		children.push(kv('主机名地址', E('div', {}, [
			E('code', {}, 'http://' + state.hostname + ':' + port),
			' ', btn('复制', false, () => copyText('http://' + state.hostname + ':' + port))
		])));
	children.push(E('p', { 'style': 'margin:12px 0;display:flex;gap:8px;flex-wrap:wrap' }, [
		btn('打开管理后台', true, () => window.open(admin, '_blank')),
		btn('重新配置地址', false, () => {
			state.stage = 'access_setup';
			state.access_confirmed = false;
			if (host) { host.innerHTML = ''; host.appendChild(renderBody()); }
		}),
		btn('停止网关（保留数据）', false, () => {
			previewAndRun('undeploy', {}, token => {
				callUndeploy(token).then(() => setTimeout(refresh, 1200)).catch(e => notify(String(e), 'error'));
			});
		})
	]));
	return [
		section('已交付 · 客户端访问链接', children),
		section('客户端接入步骤', E('ol', { 'style': 'line-height:2' }, [
			E('li', {}, '复制上面的 Base URL。'),
			E('li', {}, '在 WorkBuddy / 豆包工作 / Codex 等客户端里把 OpenAI 兼容地址改为该 URL。'),
			E('li', {}, '用「管理后台」打开网关后台，首次登录请使用上游镜像的初始管理员凭据并立即修改；填入模型服务商 API Key。'),
			E('li', {}, '在后台为每个应用或 Agent 生成受控子令牌与配额，再到用量看板查看调用与费用归因。')
		]))
	];
}

function renderBody() {
	let body = [E('h2', {}, 'AI 网关'),
		E('p', { 'class': 'cbi-section-descr' },
			'一页完成 AI 网关部署：独立数据分区、LAN 端口、密钥、容器与统一接入地址。Docker 已随固件内置，无需命令行。'),
		progressBar(),
		manualCard()];
	switch (state.stage) {
		case 'no_docker': body.push(renderNoDocker()); break;
		case 'docker_down': body.push(renderDockerDown()); break;
		case 'need_storage': body.push(renderStorage()); break;
		case 'need_deploy': body.push(renderDeploy()); break;
		case 'busy': body.push(renderBusy()); break;
		case 'failed': body.push(renderFailed()); break;
		case 'access_setup': body = body.concat(renderAccess()); break;
		case 'ready': body = body.concat(renderReady()); break;
		default: body.push(E('p', {}, state.error || '状态未知'));
	}
	body.push(section('当前状态', [
		kv('Docker', E('span', {}, (state.docker_installed ? '已内置' : '未内置') + ' / ' + (state.docker_running ? '运行中' : '未运行'))),
		kv('数据分区', E('span', {}, (state.docker_data_root || '-') + (state.data_on_overlay ? '（系统分区，需迁移）' : '（独立分区）'))),
		kv('监听', E('code', {}, (state.listen_ip || '') + ':' + (state.port || ''))),
		kv('镜像', E('code', {}, state.image || '-')),
		kv('主机名', E('code', {}, state.hostname || '（未设置）'))
	]));
	return E('div', {}, body);
}

return view.extend({
	load: function() {
		return Promise.all([
			L.resolveDefault(callStatus(), {}),
			L.resolveDefault(callCandidates(), { candidates: [] })
		]);
	},
	render: function(data) {
		state = data[0] || { success: false, stage: 'no_docker' };
		candidates = (data[1] && data[1].candidates) || [];
		if (!state.stage) state.stage = 'no_docker';
		host = E('div', { 'class': 'cbi-map' });
		host.appendChild(renderBody());
		if (state.stage === 'busy' && !timer) timer = setInterval(refresh, 2500);
		return host;
	},
	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
