'use strict';
'require baseclass';
'require rpc';

var callSystemInfo = rpc.declare({
	object: 'system',
	method: 'info'
});

return baseclass.extend({
	__init__: function () {
		this.container = document.getElementById('status-indicators');
		if (!this.container) return;
		this.cpu = this.indicator('CPU');
		this.mem = this.indicator('MEM');
		this.uptime = this.indicator('UP');
		this.poll();
		setInterval(L.bind(this.poll, this), 5000);
	},

	indicator: function (label) {
		var el = E('span', { 'class': 'wa-status-indicator', 'title': label }, [
			E('small', {}, [label]),
			E('span', { 'class': 'wa-status-value' }, ['--'])
		]);
		this.container.appendChild(el);
		return el.querySelector('.wa-status-value');
	},

	poll: function () {
		var self = this;
		L.resolveDefault(callSystemInfo(), {}).then(function (info) {
			if (!info) return;
			if (self.cpu && info.load) {
				var loads = info.load;
				if (loads.length) self.cpu.textContent = Number(loads[0]).toFixed(2);
			}
			if (self.mem && info.memory) {
				var total = Number(info.memory.total) || 0;
				var free = Number(info.memory.free) || 0;
				var buffered = Number(info.memory.buffered) || 0;
				var cached = Number(info.memory.cached) || 0;
				if (total > 0) {
					var used = Math.max(0, total - free - buffered - cached);
					self.mem.textContent = Math.round(used * 100 / total) + '%';
				}
			}
			if (self.uptime && info.uptime != null) {
				var sec = Number(info.uptime) || 0;
				var days = Math.floor(sec / 86400);
				var hours = Math.floor((sec % 86400) / 3600);
				self.uptime.textContent = days > 0 ? days + 'd ' + hours + 'h' : hours + 'h';
			}
		});
	}
});
