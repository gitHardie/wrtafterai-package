'use strict';
'require view';
'require form';
'require rpc';
'require ui';
'require uci';

const callTokenList = rpc.declare({ object: 'wrtafterai_mcp', method: 'token_list' });
const callTokenAdd = rpc.declare({ object: 'wrtafterai_mcp', method: 'token_add', params: ['name', 'level'] });
const callTokenRevoke = rpc.declare({ object: 'wrtafterai_mcp', method: 'token_revoke', params: ['name'] });
const callStatus = rpc.declare({ object: 'wrtafterai_mcp', method: 'status' });
const callRestart = rpc.declare({ object: 'wrtafterai_mcp', method: 'restart' });

let mcpMap;

function notify(msg, type) {
	ui.addTimeLimitedNotification(null, [E('p', {}, msg)], 6000, type || 'info');
}

function copyText(text) {
	if (navigator.clipboard && window.isSecureContext) {
		navigator.clipboard.writeText(text)
			.then(() => notify(_('已复制到剪贴板'), 'info'))
			.catch(() => notify(_('复制失败，请手动选择密钥'), 'error'));
		return;
	}
	let ta = E('textarea', { 'readonly': 'readonly', 'style': 'position:absolute;left:-9999px' }, text);
	document.body.appendChild(ta);
	ta.select();
	try {
		document.execCommand('copy');
		notify(_('已复制到剪贴板'), 'info');
	}
	catch (e) {
		notify(_('复制失败，请手动选择密钥'), 'error');
	}
	document.body.removeChild(ta);
}

function showNewKey(res) {
	ui.showModal(_('MCP 授权 Key 已生成'), [
		E('p', {}, _('密钥只会显示这一次，请立即复制保存。页面刷新后将无法再次查看完整密钥。')),
		E('pre', { 'class': 'mcp-new-key', 'style': 'user-select:all;word-break:break-all;padding:8px;background:#f4f4f4' }, res.key),
		E('p', {}, [
			_('接入地址：'),
			E('code', {}, res.endpoint)
		]),
		E('p', {}, _('在 Agent 平台使用 Authorization: Bearer <密钥> 调用。')),
		E('div', { 'class': 'right' }, [
			E('button', {
				'class': 'btn btn-primary',
				'type': 'button',
				'click': function() {
					copyText(res.key);
					ui.hideModal();
					setTimeout(() => window.location.reload(), 400);
				}
			}, _('复制密钥')),
			' ',
			E('button', {
				'class': 'btn',
				'type': 'button',
				'click': function() {
					ui.hideModal();
					setTimeout(() => window.location.reload(), 400);
				}
			}, _('完成'))
		])
	]);
}

function renderSkillSection(skill) {
	let children = [
		E('h3', {}, _('配套 Skill 下载')),
		E('p', { 'class': 'cbi-section-descr' },
			_('多平台通用包，内含 SKILL.md、工具清单、各平台 MCP 配置示例与 token 安全说明。'))
	];

	if (skill && skill.url) {
		children.push(E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('版本')),
			E('div', { 'class': 'cbi-value-field' }, 'v' + (skill.version || '?'))
		]));
		children.push(E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('支持平台')),
			E('div', { 'class': 'cbi-value-field' },
				(skill.platforms || []).join(' / '))
		]));
		children.push(E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('文件')),
			E('div', { 'class': 'cbi-value-field' }, E('code', {}, skill.file))
		]));
		children.push(E('div', { 'style': 'margin:12px 0' },
			E('a', {
				'class': 'btn btn-primary',
				'href': skill.url,
				'download': skill.file
			}, _('下载 Skill 包'))));
		children.push(E('ol', {}, [
			E('li', {}, _('在本页生成密钥（默认读写；仅查询场景可手动选「只读」）。')),
			E('li', {}, _('解压后按 config/ 下对应平台的示例填写接入地址与 Bearer token。')),
			E('li', {}, _('将整个 wrtafterai-router 目录安装为本地 Agent 的 skill。'))
		]));
	}
	else {
		children.push(E('p', {}, _('未找到配套 Skill 包，请确认固件包含 wrtafterai-mcp。')));
	}

	return E('div', { 'class': 'cbi-section' }, children);
}

function renderStatusSection(status) {
	return E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, _('服务状态')),
		E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('运行状态')),
			E('div', { 'class': 'cbi-value-field' },
				status && status.running ? _('运行中') : _('未运行'))
		]),
		E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('健康检查')),
			E('div', { 'class': 'cbi-value-field' },
				status && status.healthy ? 'OK' : _('未通过'))
		]),
		E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('版本')),
			E('div', { 'class': 'cbi-value-field' }, (status && status.version) || '-' )
		]),
		E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('接入地址')),
			E('div', { 'class': 'cbi-value-field' },
				E('code', {}, (status && status.endpoint) || '-'))
		]),
		E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, _('操作')),
			E('div', { 'class': 'cbi-value-field' },
				E('button', {
					'class': 'btn',
					'type': 'button',
					'click': function() {
						ui.showModal(_('重启 MCP 服务'), E('em', {}, _('请稍候…')));
						callRestart().then(function(res) {
							ui.hideModal();
							if (res && res.success) {
								notify(_('MCP 服务已重启'), 'info');
								setTimeout(() => window.location.reload(), 600);
							}
							else
								notify((res && res.error) || _('重启失败'), 'error');
						}).catch(function(e) {
							ui.hideModal();
							notify(String(e), 'error');
						});
					}
				}, _('重启服务')))
		])
	]);
}

function renderTokenSection(tokens) {
	let tbody = E('tbody');
	let list = (tokens && tokens.tokens) || [];

	if (!list.length)
		tbody.appendChild(E('tr', {}, E('td', { 'colspan': '4' }, _('暂无密钥，请在下方生成。'))));

	for (let t of list) {
		let revokeBtn = E('button', {
			'class': 'btn btn-danger',
			'type': 'button',
			'click': function() {
				ui.showModal(_('吊销密钥'), [
					E('p', {}, _('确定吊销「%s」吗？使用该密钥的 Agent 将立即失去访问权限。').format(t.name)),
					E('div', { 'class': 'right' }, [
						E('button', {
							'class': 'btn',
							'type': 'button',
							'click': () => ui.hideModal()
						}, _('取消')),
						' ',
						E('button', {
							'class': 'btn btn-danger',
							'type': 'button',
							'click': function() {
								callTokenRevoke(t.name).then(function(res) {
									ui.hideModal();
									if (res && res.success) {
										notify(_('已吊销'), 'info');
										setTimeout(() => window.location.reload(), 600);
									}
									else
										notify((res && res.error) || _('吊销失败'), 'error');
								}).catch(function(e) {
									ui.hideModal();
									notify(String(e), 'error');
								});
							}
						}, _('确定吊销'))
					])
				]);
			}
		}, _('吊销'));

		tbody.appendChild(E('tr', {}, [
			E('td', {}, t.name),
			E('td', {}, t.level === 'write' ? _('读写') : _('只读')),
			E('td', {}, E('code', {}, t.key_masked)),
			E('td', {}, revokeBtn)
		]));
	}

	let nameInput = E('input', {
		'type': 'text',
		'class': 'cbi-input-text',
		'placeholder': _('留空自动生成，例如 office_agent'),
		'maxlength': '32'
	});
	let levelSelect = E('select', { 'class': 'cbi-input-select' }, [
		E('option', { 'value': 'write', 'selected': 'selected' }, _('读写（默认）')),
		E('option', { 'value': 'readonly' }, _('只读'))
	]);

	let addBtn = E('button', {
		'class': 'btn btn-primary',
		'type': 'button',
		'click': function() {
			let name = nameInput.value.trim();
			let level = levelSelect.value;
			if (name && (!/^[A-Za-z0-9_]{1,32}$/.test(name) || name === 'server')) {
				notify(_('名称须为 1-32 位字母、数字或下划线，留空则自动生成'), 'error');
				return;
			}
			addBtn.disabled = true;
			callTokenAdd(name, level).then(function(res) {
				addBtn.disabled = false;
				if (!res || !res.success) {
					notify((res && res.error) || _('生成失败'), 'error');
					return;
				}
				showNewKey(res);
			}).catch(function(e) {
				addBtn.disabled = false;
				notify(String(e), 'error');
			});
		}
	}, _('生成密钥'));

	return E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, _('访问密钥')),
		E('p', { 'class': 'cbi-section-descr' }, _('系统默认不预置密钥。生成时默认「读写」，仅需查询可改为「只读」；保存后立即生效，无需重启服务。完整密钥仅显示一次，下方列表只显示脱敏值。')),
		E('table', { 'class': 'table' }, [
			E('thead', {}, E('tr', {}, [
				E('th', {}, _('名称')),
				E('th', {}, _('权限')),
				E('th', {}, _('密钥')),
				E('th', {}, _('操作'))
			])),
			tbody
		]),
		E('div', { 'style': 'display:flex;gap:8px;align-items:center;margin-top:12px;flex-wrap:wrap' }, [
			nameInput,
			levelSelect,
			addBtn
		])
	]);
}

return view.extend({
	load: function() {
		return Promise.all([
			L.resolveDefault(callTokenList(), { tokens: [] }),
			L.resolveDefault(callStatus(), {}),
			uci.load('wrtafterai-mcp')
		]);
	},

	render: function(data) {
		let tokens = data[0] || { tokens: [] };
		let status = data[1] || {};

		mcpMap = new form.Map('wrtafterai-mcp', _('MCP 授权'),
			_('管理 AI Agent 接入本路由器的密钥与服务参数；当前 48 个工具（31 只读 + 17 受控写）。'));

		let s = mcpMap.section(form.NamedSection, '_status');
		s.anonymous = true;
		s.render = function() {
			return renderStatusSection(status);
		};

		s = mcpMap.section(form.NamedSection, '_skill');
		s.anonymous = true;
		s.render = function() {
			return renderSkillSection(status.skill);
		};

		s = mcpMap.section(form.NamedSection, '_tokens');
		s.anonymous = true;
		s.render = function() {
			return renderTokenSection(tokens);
		};

		s = mcpMap.section(form.NamedSection, 'server', 'server', _('服务设置'));
		s.option(form.Flag, 'enabled', _('启用 MCP 服务'),
			_('关闭后 Agent 将无法连接。'));
		s.option(form.Value, 'listen', _('监听地址'),
			_('格式 地址:端口，例如 0.0.0.0:8443。修改后需重启服务。')).datatype = 'string';
		s.option(form.Value, 'domain', _('接入域名'),
			_('局域网域名，需在 dnsmasq 中配置解析；默认 wrt.afterai。'));
		s.option(form.Value, 'audit', _('审计日志路径'),
			_('记录工具调用与认证失败事件。'));
		s.option(form.Flag, 'tls', _('启用 TLS'),
			_('当前版本 HTTP 服务未启用 TLS，请仅在可信内网使用。'));

		return mcpMap.render();
	},

	handleSaveApply: function() {
		return mcpMap.save().then(function() {
			return callRestart();
		}).then(function(res) {
			if (res && res.success)
				notify(_('设置已保存，MCP 服务已重启'), 'info');
			else
				notify((res && res.error) || _('设置已保存，但服务重启失败'), 'error');
		}).catch(function(e) {
			notify(String(e), 'error');
		});
	},

	handleSave: null,
	handleReset: null
});
