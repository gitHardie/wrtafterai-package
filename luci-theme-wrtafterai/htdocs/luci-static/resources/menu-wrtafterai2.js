'use strict';
'require baseclass';
'require ui';

return baseclass.extend({
	icons: {
		status: '<line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/>',
		system: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
		network: '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>',
		services: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
		nas: '<line x1="22" y1="12" x2="2" y2="12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/><line x1="6" y1="16" x2="6.01" y2="16"/><line x1="10" y1="16" x2="10.01" y2="16"/>',
		vpn: '<rect x="3" y1="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
		docker: '<path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/>',
		logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
		_default: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>'
	},

	__init__: function () {
		var self = this;
		this.commandItems = [];
		this.commandIndex = 0;
		ui.menu.load().then(function (tree) {
			self.render(tree);
			self.bindChrome();
			self.bindCommandPalette();
		});
	},

	icon: function (name) {
		var data = this.icons[name] || this.icons._default;
		var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		svg.setAttribute('viewBox', '0 0 24 24');
		svg.setAttribute('fill', 'none');
		svg.setAttribute('stroke', 'currentColor');
		svg.setAttribute('stroke-width', '1.5');
		svg.setAttribute('stroke-linecap', 'round');
		svg.setAttribute('stroke-linejoin', 'round');
		svg.setAttribute('class', 'wa-nav-icon');
		svg.innerHTML = data;
		return svg;
	},

	url: function (path) {
		return L.url.apply(L, path);
	},

	kids: function (node) {
		return ui.menu.getChildren(node).filter(function (child) {
			return child.name !== 'glass';
		});
	},

	activeTop: function (topChildren) {
		var first = L.env.requestpath && L.env.requestpath[0];
		for (var i = 0; i < topChildren.length; i++) {
			if (topChildren[i].name === first) return topChildren[i];
		}
		return topChildren[0] || null;
	},

	render: function (tree) {
		var topChildren = this.kids(tree);
		var active = this.activeTop(topChildren);
		var nav = document.getElementById('sidebar-nav');
		var headerNav = document.getElementById('header-nav');
		var headerTabs = document.getElementById('header-tabs');
		var headerSub = document.getElementById('header-sub');

		if (nav) nav.innerHTML = '';
		if (headerTabs) headerTabs.innerHTML = '';
		if (headerSub) {
			headerSub.innerHTML = '';
			headerSub.classList.remove('active');
			document.body.classList.remove('wa-has-subnav');
		}
		if (headerNav) {
			headerNav.querySelectorAll('.wa-mode-tab').forEach(function (el) { el.remove(); });
		}

		if (topChildren.length > 1 && headerNav) {
			for (var i = 0; i < topChildren.length; i++) {
				var top = topChildren[i];
				var tab = E('a', {
					'class': 'wa-mode-tab' + (active && top.name === active.name ? ' active' : ''),
					'href': this.url([top.name])
				}, [_(top.title)]);
				headerNav.appendChild(tab);
			}
		}

		if (active && nav) this.renderSidebar(nav, active, [active.name]);

		var title = '';
		var node = tree;
		for (var d = 0; d < L.env.dispatchpath.length && node; d++) {
			node = node.children[L.env.dispatchpath[d]];
			if (node && node.title) title = node.title;
		}
		var titleEl = document.getElementById('header-title');
		if (titleEl) titleEl.textContent = title ? _(title) : '';

		if (L.env.dispatchpath.length >= 3 && headerSub) {
			var tabNode = tree;
			var tabPath = [];
			for (var t = 0; t < 3 && tabNode; t++) {
				tabNode = tabNode.children[L.env.dispatchpath[t]];
				tabPath.push(L.env.dispatchpath[t]);
			}
			if (tabNode) this.renderTabs(headerSub, tabNode, tabPath);
		}

		this.commandItems = [];
		this.flatten(tree, [], this.commandItems);
	},

	renderSidebar: function (container, tree, basePath) {
		var children = this.kids(tree);
		for (var i = 0; i < children.length; i++) {
			var child = children[i];
			var sub = this.kids(child);
			var path = basePath.concat([child.name]);
			var active = L.env.dispatchpath[1] === child.name;
			var link = E('a', {
				'class': 'wa-nav-item' + (active ? ' active' : ''),
				'href': this.url(sub.length ? path.concat([sub[0].name]) : path)
			}, [this.icon(child.name), E('span', { 'class': 'wa-nav-label' }, [_(child.title)])]);
			container.appendChild(link);

			if (sub.length) {
				var group = E('div', { 'class': 'wa-nav-sub' + (active ? ' active' : '') });
				for (var j = 0; j < sub.length; j++) {
					var item = sub[j];
					var itemPath = path.concat([item.name]);
					var itemActive = active && L.env.dispatchpath[2] === item.name;
					group.appendChild(E('a', {
						'class': 'wa-nav-sub-item' + (itemActive ? ' active' : ''),
						'href': this.url(itemPath)
					}, [_(item.title)]));
				}
				container.appendChild(group);
			}
		}
	},

	renderTabs: function (container, tree, basePath) {
		var children = this.kids(tree);
		if (!children.length) return;
		for (var i = 0; i < children.length; i++) {
			var child = children[i];
			var active = L.env.dispatchpath[3] === child.name;
			container.appendChild(E('a', {
				'class': 'wa-sub-tab' + (active ? ' active' : ''),
				'href': this.url(basePath.concat([child.name]))
			}, [_(child.title)]));
		}
		container.classList.add('active');
		document.body.classList.add('wa-has-subnav');
	},

	flatten: function (node, path, out) {
		var children = this.kids(node);
		for (var i = 0; i < children.length; i++) {
			var child = children[i];
			var next = path.concat([child.name]);
			if (child.title) out.push({ title: _(child.title), path: next, url: this.url(next) });
			this.flatten(child, next, out);
		}
	},

	bindChrome: function () {
		var toggle = document.getElementById('menu-toggle');
		var sidebar = document.getElementById('sidebar');
		var overlay = document.getElementById('sidebar-overlay');
		function close() {
			if (sidebar) sidebar.classList.remove('open');
			if (overlay) overlay.classList.remove('active');
		}
		if (toggle) toggle.addEventListener('click', function () {
			if (!sidebar) return;
			sidebar.classList.toggle('open');
			if (overlay) overlay.classList.toggle('active');
		});
		if (overlay) overlay.addEventListener('click', close);
		document.addEventListener('keydown', function (ev) {
			if (ev.key === 'Escape') close();
		});
	},

	bindCommandPalette: function () {
		var self = this;
		var palette = document.getElementById('command-palette');
		var input = document.getElementById('command-input');
		var results = document.getElementById('command-results');
		var trigger = document.getElementById('command-trigger');
		if (!palette || !input || !results) return;

		function open() {
			palette.hidden = false;
			input.value = '';
			self.commandIndex = 0;
			self.renderCommands('');
			setTimeout(function () { input.focus(); }, 0);
		}
		function close() { palette.hidden = true; }
		function run(item) {
			if (!item) return;
			close();
			window.location.href = item.url;
		}

		if (trigger) trigger.addEventListener('click', open);
		palette.addEventListener('click', function (ev) { if (ev.target === palette) close(); });
		input.addEventListener('input', function () { self.commandIndex = 0; self.renderCommands(input.value); });
		input.addEventListener('keydown', function (ev) {
			var items = results.querySelectorAll('.wa-command-item');
			if (ev.key === 'ArrowDown') {
				ev.preventDefault();
				self.commandIndex = Math.min(self.commandIndex + 1, items.length - 1);
			} else if (ev.key === 'ArrowUp') {
				ev.preventDefault();
				self.commandIndex = Math.max(self.commandIndex - 1, 0);
			} else if (ev.key === 'Enter') {
				ev.preventDefault();
				run(self.filteredCommands[self.commandIndex]);
			} else if (ev.key === 'Escape') {
				close();
			}
			for (var i = 0; i < items.length; i++) items[i].classList.toggle('active', i === self.commandIndex);
		});
		document.addEventListener('keydown', function (ev) {
			if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'k') {
				ev.preventDefault();
				palette.hidden ? open() : close();
			}
		});
	},

	renderCommands: function (query) {
		var self = this;
		var results = document.getElementById('command-results');
		if (!results) return;
		var q = String(query || '').toLowerCase();
		this.filteredCommands = this.commandItems.filter(function (item) {
			return !q || item.title.toLowerCase().indexOf(q) >= 0;
		}).slice(0, 12);
		results.innerHTML = '';
		if (!this.filteredCommands.length) {
			results.appendChild(E('p', { 'class': 'wa-command-empty' }, [_('No matching pages')]));
			return;
		}
		this.filteredCommands.forEach(function (item, index) {
			var row = E('button', {
				'type': 'button',
				'class': 'wa-command-item' + (index === self.commandIndex ? ' active' : '')
			}, [E('span', {}, [item.title]), E('small', {}, [item.path.join(' / ')])]);
			row.addEventListener('click', function () { window.location.href = item.url; });
			results.appendChild(row);
		});
	}
});
