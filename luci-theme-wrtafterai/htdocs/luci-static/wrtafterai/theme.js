(function () {
	'use strict';

	/* ---------- theme mode ---------- */
	function currentMode() {
		var mode = 'auto';
		try { mode = localStorage.getItem('wrtafterai-theme') || 'auto'; } catch (e) {}
		return (mode === 'dark' || mode === 'light') ? mode : 'auto';
	}

	function resolvedDark(mode) {
		return mode === 'dark' || (mode === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
	}

	function applyMode(mode) {
		var dark = resolvedDark(mode);
		var meta = document.getElementById('meta-theme-color');
		document.documentElement.dataset.theme = mode;
		document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
		if (meta) meta.content = dark ? '#0B0E14' : '#F5F7FA';
	}

	function cycleMode() {
		var order = ['auto', 'light', 'dark'];
		var next = order[(order.indexOf(currentMode()) + 1) % order.length];
		try { localStorage.setItem('wrtafterai-theme', next); } catch (e) {}
		applyMode(next);
	}

	/* ---------- primitive tagging ----------
	   One rule set for all content: inspect the shape of a container and give it
	   a primitive plus modifiers.  Unknown plugin markup lands in a primitive
	   automatically, so no page-specific CSS is ever needed. */
	/* A node can satisfy several tagging rules (e.g. #content_syslog is both
	   a .cbi-section/panel and the log container).  Keep a SET of rule names:
	   a scalar value here made rules overwrite one another, so the loser
	   re-ran on every normalize() pass and rebuilt DOM indefinitely. */
	function mark(node, name) {
		if (!node) return false;
		var names = node.dataset.waNormalized ? node.dataset.waNormalized.split(' ') : [];
		if (names.indexOf(name) !== -1) return false;
		names.push(name);
		node.dataset.waNormalized = names.join(' ');
		return true;
	}

	function primitive(node, name) {
		if (node && !node.dataset.waPrimitive)
			node.dataset.waPrimitive = name;
	}

	function tagOnce(root, selector, name, handler) {
		var nodes = root.querySelectorAll(selector);
		for (var i = 0; i < nodes.length; i++) {
			if (!mark(nodes[i], name))
				continue;
			primitive(nodes[i], name);
			if (handler) handler(nodes[i]);
		}
	}

	function tagContainers() {
		var root = document.getElementById('view') || document.getElementById('maincontent') || document.body;

		tagOnce(root, '.includes', 'grid', function (el) {
			/* .wa-status-grid is the six-track status layout defined in
			   patterns.css; without it auto-fit leaves a 2+1 hole at 1024px. */
			el.classList.add('wa-grid', 'wa-status-grid');
			var sections = el.querySelectorAll(':scope > .cbi-section');
			for (var s = 0; s < sections.length; s++) {
				var section = sections[s];
				if (section.dataset.waStatus === '1') continue;
				section.dataset.waStatus = '1';
				section.classList.add('wa-status-section', 'wa-panel');
				primitive(section, 'panel');
				var rows = section.querySelectorAll('tr').length;
				var wide = !!section.querySelector('.network-status-table, .assoclist, .leases, .leases6, .cbi-section-actions, table.wa-table');
				if (wide || rows > 5) section.dataset.waSpan = 'full';
			}
		});

		tagOnce(root, '.network-status-table', 'object-grid', function (el) { el.classList.add('wa-grid'); });
		tagOnce(root, '.ifacebox', 'object', function (el) { el.classList.add('wa-object'); });
		tagOnce(root, '.ifacebadge, .label, .badge, .zonebadge', 'badge', function (el) { el.classList.add('wa-badge'); });
		tagOnce(root, '.cbi-progressbar', 'progress', function (el) { el.classList.add('wa-progress'); });
		/* Any anchored popover maps to the overlay primitive, including the
		   DHCPv6 statistics tooltip inside an ifacebox. */
		tagOnce(root, '.cbi-tooltip-container', 'overlay-anchor', function (el) { el.classList.add('wa-overlay-anchor'); });
		tagOnce(root, '.cbi-tooltip', 'overlay', function (el) {
			el.classList.add('wa-overlay');
			if (el.classList.contains('left')) el.classList.add('left');
		});
		tagOnce(root, '.alert-message', 'notice', function (el) { el.classList.add('wa-notice'); });
		tagOnce(root, '.dashboard-kpi-row, .dashboard-charts, .dashboard-net-grid', 'grid', function (el) { el.classList.add('wa-grid'); });
		tagOnce(root, '.dashboard-kpi', 'metric', function (el) { el.classList.add('wa-metric'); });

		/* Data tables are either real <table> or CBI's div-based pseudo table
		   (.cbi-section-table with .tr/.td).  Both get the same primitive and a
		   scroll viewport; without it, table cells with width:100% collapse to
		   their minimum content width and wrap one character per line. */
		tagOnce(root, 'table.table, table.cbi-section-table, div.cbi-section-table, div.cbi-table, table.cbi-table', 'table', function (table) {
			table.classList.add('wa-table');
			if (table.closest('.wa-table-scroll')) return;
			var headers = table.querySelectorAll('tr th, .tr .th, th').length;
			var cells = table.querySelectorAll('td, .td').length;
			var hasActions = !!table.querySelector('.cbi-section-actions');
			var dense = table.classList.contains('leases') || table.classList.contains('leases6') || table.classList.contains('assoclist');
			/* A short header-free two-column table is a key/value list, not a grid. */
			if (!dense && !hasActions && headers === 0 && cells > 0 && cells <= 12) return;
			var wrapper = document.createElement('div');
			wrapper.className = 'wa-table-scroll';
			table.parentNode.insertBefore(wrapper, table);
			wrapper.appendChild(table);
		});

		/* Shape dispatch instead of unconditional 'field' tagging: LuCI emits
		   .cbi-value-title/.cbi-value-field only when an option has a title.
		   A titleless value (custom CBI view, TextValue with null title) is a
		   content container; calling it a two-column field dropped its content
		   into the 200px label track (OpenClash log, vlmcsd ini editor). */
		tagOnce(root, '.cbi-value', 'field', function (el) {
			var label = el.querySelector(':scope > .cbi-value-title');
			var field = el.querySelector(':scope > .cbi-value-field');
			/* The label decides: no label track means no two-column field.
			   Mirrors the :not(:has(> .cbi-value-title)) compat guard so JS
			   tagging and CSS can never disagree about the primitive. */
			if (!label) {
				el.classList.add('wa-field-content');
				el.dataset.waPrimitive = 'content';
			}
			else {
				el.classList.add('wa-field');
				if (label) label.classList.add('wa-field-label');
				if (field) field.classList.add('wa-field-control');
			}
			var descr = el.querySelector('.cbi-value-description, .cbi-value-descr');
			if (descr) descr.classList.add('wa-field-descr');
		});

		tagOnce(root, '.cbi-page-actions', 'action-bar', function (el) { el.classList.add('wa-action-bar'); });
		tagOnce(root, '.cbi-section', 'panel', function (el) { el.classList.add('wa-panel'); });

		/* Generic fallback: a small two-column table inside a panel is a key/value list. */
		tagOnce(root, '.cbi-section > table.table:not(.leases):not(.leases6):not(.assoclist)', 'kv', function (el) {
			var trs = el.querySelectorAll('tr');
			if (trs.length > 5) return;
			el.classList.add('wa-kv');
			for (var i = 0; i < trs.length; i++) {
				var cells = trs[i].children;
				if (cells.length !== 2) continue;
				trs[i].classList.add('wa-kv-row');
				cells[0].classList.add('wa-kv-key');
				cells[1].classList.add('wa-kv-value');
			}
		});

		/* Simple form fields pair up; complex fields stay full width. */
		var sections = root.querySelectorAll('.cbi-section');
		for (var i = 0; i < sections.length; i++) {
			var section = sections[i];
			if (section.dataset.waFields) continue;
			if (section.classList.contains('wa-status-section')) continue;
			var values = section.querySelectorAll(':scope > .cbi-value');
			if (values.length < 2) continue;
			var simple = 0;
			for (var j = 0; j < values.length; j++) {
				var field = values[j].querySelector(':scope > .cbi-value-field');
				var ok = !!field && !field.querySelector('table, .cbi-section, .cbi-section-node, .cbi-dynlist, .cbi-tabmenu, .cbi-dropdown, .cbi-section-table');
				values[j].dataset.waFieldKind = ok ? 'simple' : 'complex';
				if (ok) simple++;
			}
			if (simple >= 2) {
				section.dataset.waFields = 'mixed';
				for (var k = 0; k < values.length; k++)
					if (values[k].dataset.waFieldKind === 'complex') values[k].dataset.waSpan = 'full';
			}
		}
	}

	/* ---------- log console ---------- */
	function wrapLogField(label) {
		var control = label.htmlFor ? document.getElementById(label.htmlFor) : null;
		if (!control || label.parentNode.classList.contains('wa-toolbar-item'))
			return;
		label.style.margin = '';
		if (control.style) {
			control.style.margin = '';
			control.style.marginBottom = '';
		}
		var field = document.createElement('div');
		field.className = 'wa-toolbar-item';
		label.parentNode.insertBefore(field, label);
		field.appendChild(label);
		field.appendChild(control);
	}

	function mergeLogNegation(fields) {
		for (var i = 0; i < fields.length - 1; i++) {
			var a = fields[i], b = fields[i + 1];
			var negate = a.querySelector('input[type="checkbox"]');
			var label = a.querySelector('label');
			if (!negate || !label || a.querySelectorAll('input, select').length !== 1 || b.querySelector('input[type="checkbox"]'))
				continue;
			b.insertBefore(label, b.firstChild);
			b.insertBefore(negate, label.nextSibling);
			if (a.parentNode) a.parentNode.removeChild(a);
			i--;
			fields = b.parentNode ? b.parentNode.querySelectorAll('.wa-toolbar-item') : fields;
		}
	}

	function normalizeLog(container) {
		if (!mark(container, 'log')) return;
		container.classList.add('wa-log-view');
		primitive(container, 'stack');

		var toolbar = document.createElement('div');
		toolbar.className = 'wa-log-toolbar wa-toolbar';
		primitive(toolbar, 'toolbar');
		var actions = document.createElement('div');
		actions.className = 'wa-log-actions wa-actions wa-actions-right';
		primitive(actions, 'actions');
		var body = document.createElement('div');
		body.className = 'wa-log-body';

		var description = container.querySelector('.cbi-section-descr');
		if (description && description.nextSibling) container.insertBefore(toolbar, description.nextSibling);
		else container.insertBefore(toolbar, container.firstChild);
		container.insertBefore(actions, toolbar.nextSibling);
		container.insertBefore(body, actions.nextSibling);

		var rows = [];
		var children = container.children;
		for (var i = 0; i < children.length; i++) {
			var child = children[i];
			if (child === toolbar || child === actions || child === body) continue;
			if (child.tagName === 'DIV' && (child.querySelector('#logFacilitySelect') || child.querySelector('#logTextFilter')))
				rows.push(child);
		}

		rows.forEach(function (row) {
			row.classList.add('wa-log-filter-row');
			var labels = row.querySelectorAll('label[for]');
			for (var j = 0; j < labels.length; j++) wrapLogField(labels[j]);
			toolbar.appendChild(row);
		});
		mergeLogNegation(toolbar.querySelectorAll('.wa-toolbar-item'));

		var textarea = container.querySelector('#syslog, .cbi-input-textarea');
		if (textarea) {
			textarea.classList.add('wa-console');
			primitive(textarea, 'console');
			body.appendChild(textarea);
		}

		[document.getElementById('scrollDownButton'), document.getElementById('scrollUpButton')].forEach(function (button) {
			if (!button) return;
			var holder = button.parentNode;
			actions.appendChild(button);
			if (holder && holder.tagName === 'DIV' && !holder.children.length && holder.parentNode === container)
				container.removeChild(holder);
		});
	}

	/* ---------- boot ---------- */
	function normalize() {
		tagContainers();
		normalizeLog(document.getElementById('content_syslog'));
	}

	var timer = null;
	function scheduleNormalize() {
		if (timer) clearTimeout(timer);
		timer = setTimeout(function () { timer = null; normalize(); }, 80);
	}

	window.wrtafteraiNormalize = normalize;
	applyMode(currentMode());

	document.addEventListener('DOMContentLoaded', function () {
		var buttons = document.querySelectorAll('.wa-theme-toggle');
		for (var i = 0; i < buttons.length; i++) buttons[i].addEventListener('click', cycleMode);

		normalize();
		if (window.MutationObserver) {
			/* Only structural additions matter.  Log polling rewrites a textarea's
			   value/rows (no childList change) and must not re-trigger normalization. */
			var structural = '.cbi-section, .cbi-section-table, .table, .cbi-value, .ifacebox, .network-status-table, .cbi-page-actions, table';
			var observer = new MutationObserver(function (records) {
				for (var i = 0; i < records.length; i++) {
					var added = records[i].addedNodes;
					for (var j = 0; j < added.length; j++) {
						var n = added[j];
						if (n.nodeType !== 1) continue;
						if (n.matches(structural) || n.querySelector(structural)) {
							scheduleNormalize();
							return;
						}
					}
				}
			});
			observer.observe(document.documentElement, { childList: true, subtree: true });
		}
	});

	window.addEventListener('load', normalize);

	var media = window.matchMedia('(prefers-color-scheme: dark)');
	if (media.addEventListener)
		media.addEventListener('change', function () { if (currentMode() === 'auto') applyMode('auto'); });
	else if (media.addListener)
		media.addListener(function () { if (currentMode() === 'auto') applyMode('auto'); });
})();
