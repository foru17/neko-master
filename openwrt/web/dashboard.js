'use strict';

const byId = (id) => document.getElementById(id);
const chineseNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
const timeLabel = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const dateLabel = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const dimensionNames = ['域名', '目标 IP', '客户端', '代理策略', '规则'];
const sortNames = { down: '下载', up: '上传', total: '合计' };
let snapshot = {};
let hours = 24;
let dimension = 0;
let sort = 'total';
let descending = true;
let busy = false;

function bytes(value) {
	const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'];
	let index = 0;
	while (value >= 1024 && index < units.length - 1) {
		value /= 1024;
		index++;
	}
	return chineseNumber.format(value) + ' ' + units[index];
}

function routerURL(path) {
	return new URL('/cgi-bin/luci/admin/services/neko-lite' + path, 'http://' + location.hostname).href;
}

function showLogin(message) {
	if (message)
		byId('login-message').textContent = message;
	byId('login-link').href = routerURL('');
	byId('dashboard').hidden = true;
	byId('login').hidden = false;
}

function updateStatus(status, message) {
	const labels = { ready: '正在采集', connecting: '正在连接', error: '采集异常' };
	const messages = {
		http_401: 'Mihomo 拒绝了访问，请在采集设置里核对控制器密钥。',
		http_403: 'Mihomo 拒绝了访问，请在采集设置里核对控制器密钥。',
		controller_unavailable: '无法连接本机 Mihomo，请核对控制器端口和监听地址。',
		invalid_response: '控制器返回的数据无法读取，请核对 Mihomo 控制端口。',
		response_too_large: '控制器响应超过采集上限。'
	};
	const target = byId('collector-status');
	const text = labels[status] || '面板连接中断';
	if (target.textContent !== text)
		target.textContent = text;
	target.dataset.state = status || 'error';
	const detail = byId('status-detail');
	detail.textContent = status === 'error' ? (messages[message] || '暂时无法读取最新采集数据。') : '';
	detail.hidden = !detail.textContent;
}

function paintSummary(data) {
	const valid = data.status === 'ready';
	const rates = data.rate || {};
	const day = data.day || {};
	const total = (day.up || 0) + (day.down || 0);
	const decimal = total ? (day.down || 0) / total : 0;
	const content = {
		'live-down': valid ? bytes(rates.down || 0) + '/s' : '—',
		'live-up': valid ? bytes(rates.up || 0) + '/s' : '—',
		active: valid ? chineseNumber.format(data.active) : '—',
		'day-total': data.day ? bytes(total) : '—',
		'mix-total': data.day ? bytes(total) : '—',
		'day-down': data.day ? bytes(day.down || 0) : '—',
		'day-up': data.day ? bytes(day.up || 0) : '—',
		'pct-down': total ? chineseNumber.format(decimal * 100) + '%' : '—',
		'pct-up': total ? chineseNumber.format((1 - decimal) * 100) + '%' : '—',
		'last-sample': data.lastOK ? '最近采集 ' + new Date(data.lastOK * 1000).toLocaleString('zh-CN') : '等待首次采集',
		'poll-interval': data.interval ? '采样间隔 ' + data.interval + ' 秒' : ''
	};
	for (const [key, value] of Object.entries(content))
		byId(key).textContent = value;
	const ring = byId('mix-ring');
	ring.toggleAttribute('data-empty', !total);
	ring.style.setProperty('--download-pct', decimal * 100 + '%');
}

function trendData() {
	const step = snapshot.bucketSize || 300;
	const end = Math.floor((snapshot.updated || Date.now() / 1000) / step) * step;
	const start = end - hours * 3600 + step;
	const buckets = (snapshot.history || []).filter((bucket) => bucket.at >= start && bucket.at <= end);
	return { step, start, end, buckets };
}

function drawChart(event) {
	const canvas = byId('trend-chart');
	const tooltip = byId('chart-tooltip');
	tooltip.hidden = true;
	if (!canvas.clientWidth)
		return;
	const { step, start, end, buckets } = trendData();
	const width = canvas.clientWidth;
	const height = canvas.clientHeight;
	const density = Math.min(window.devicePixelRatio || 1, 2);
	canvas.width = Math.round(width * density);
	canvas.height = Math.round(height * density);
	const ctx = canvas.getContext('2d');
	ctx.scale(density, density);
	const style = getComputedStyle(canvas);
	const grid = style.getPropertyValue('--line').trim();
	const axis = style.getPropertyValue('--axis').trim();
	const left = width < 350 ? 45 : 56;
	const right = width - 10;
	const top = 12;
	const bottom = height - 28;
	const span = Math.max(end - start, step);
	const xAt = (at) => left + (at - start) * (right - left) / span;
	const rawMax = Math.max(1, ...buckets.map((bucket) => Math.max(bucket.up, bucket.down)));
	const scale = 1024 ** Math.floor(Math.log(rawMax) / Math.log(1024));
	const maximum = Math.ceil(rawMax / scale) * scale;
	const yAt = (value) => bottom - value * (bottom - top) / maximum;
	const values = new Map(buckets.map((bucket) => [bucket.at, bucket]));
	byId('chart-empty').hidden = buckets.length > 0;

	ctx.font = '11px system-ui, sans-serif';
	ctx.textBaseline = 'middle';
	ctx.textAlign = 'right';
	ctx.strokeStyle = grid;
	ctx.fillStyle = axis;
	for (let i = 0; i <= 4; i++) {
		const value = maximum * i / 4;
		const y = yAt(value);
		ctx.beginPath();
		ctx.moveTo(left, y);
		ctx.lineTo(right, y);
		ctx.stroke();
		ctx.fillText(bytes(value), left - 6, y);
	}
	const labels = width < 450 ? 3 : 5;
	for (let i = 0; i < labels; i++) {
		const at = start + (end - start) * i / (labels - 1);
		const x = xAt(at);
		ctx.textAlign = i === 0 ? 'left' : i === labels - 1 ? 'right' : 'center';
		ctx.fillText(timeLabel.format(at * 1000), x, bottom + 15);
	}
	if (!buckets.length)
		return;

	for (const series of [{ key: 'down', color: '--blue' }, { key: 'up', color: '--mint', dash: [5, 4] }]) {
		const color = style.getPropertyValue(series.color).trim();
		const first = buckets[0].at;
		ctx.beginPath();
		for (let at = first; at <= end; at += step) {
			const y = yAt(values.get(at)?.[series.key] || 0);
			if (at === first)
				ctx.moveTo(xAt(at), y);
			else
				ctx.lineTo(xAt(at), y);
		}
		ctx.lineWidth = 2;
		ctx.strokeStyle = color;
		ctx.setLineDash(series.dash || []);
		ctx.stroke();
		if (!series.dash && first < end) {
			ctx.lineTo(right, bottom);
			ctx.lineTo(xAt(first), bottom);
			ctx.closePath();
			const shade = ctx.createLinearGradient(0, top, 0, bottom);
			shade.addColorStop(0, color + '34');
			shade.addColorStop(1, color + '04');
			ctx.fillStyle = shade;
			ctx.fill();
		}
		if (first === end) {
			ctx.beginPath();
			ctx.arc(right - 2, yAt(values.get(end)[series.key]), 2.5, 0, 2 * Math.PI);
			ctx.fillStyle = color;
			ctx.fill();
		}
	}
	ctx.setLineDash([]);
	if (event) {
		const offset = event.clientX - canvas.getBoundingClientRect().left;
		if (offset < xAt(buckets[0].at) || offset > right)
			return;
		const at = start + Math.round((offset - left) * span / (right - left) / step) * step;
		const value = values.get(at) || {};
		ctx.lineWidth = 1;
		ctx.strokeStyle = axis;
		ctx.beginPath();
		ctx.moveTo(xAt(at), top);
		ctx.lineTo(xAt(at), bottom);
		ctx.stroke();
		tooltip.textContent = dateLabel.format(at * 1000) + '\n下载 ' + bytes(value.down || 0) + '  /  上传 ' + bytes(value.up || 0);
		tooltip.style.left = Math.max(3, Math.min(xAt(at) + 8, width - 166)) + 'px';
		tooltip.hidden = false;
	}
}

function cell(tag, text) {
	const node = document.createElement(tag);
	node.textContent = text;
	return node;
}

function emptyRow(target, columns, message) {
	const row = document.createElement('tr');
	row.className = 'rank-empty';
	const item = cell('td', message);
	item.colSpan = columns;
	row.append(item);
	target.replaceChildren(row);
}

function paintHistory() {
	if (!byId('history-details').open)
		return;
	const rows = byId('history-rows');
	const { buckets } = trendData();
	if (!buckets.length) {
		emptyRow(rows, 3, '这个时段暂无采集数据');
		return;
	}
	rows.replaceChildren(...buckets.slice().reverse().map((bucket) => {
		const row = document.createElement('tr');
		const time = cell('th', dateLabel.format(bucket.at * 1000));
		time.scope = 'row';
		row.append(time, cell('td', bytes(bucket.down)), cell('td', bytes(bucket.up)));
		return row;
	}));
}

function paintRankings() {
	const rows = byId('rank-rows');
	const search = byId('rank-search').value.trim().toLowerCase();
	const input = snapshot.ranks?.[dimension] || [];
	const score = (row) => sort === 'total' ? row.up + row.down : row[sort];
	const filtered = input.filter((row) => row.label.toLowerCase().includes(search))
		.sort((a, b) => (descending ? score(b) - score(a) : score(a) - score(b)) || a.label.localeCompare(b.label, 'zh-CN'));
	byId('rank-name').textContent = dimensionNames[dimension];
	for (const th of document.querySelectorAll('[data-sort-header]')) {
		const selected = th.dataset.sortHeader === sort;
		const button = th.querySelector('button');
		button.textContent = sortNames[th.dataset.sortHeader] + (selected ? (descending ? ' ↓' : ' ↑') : '');
		if (selected)
			th.setAttribute('aria-sort', descending ? 'descending' : 'ascending');
		else
			th.removeAttribute('aria-sort');
	}
	if (!filtered.length) {
		emptyRow(rows, 4, search ? '没有符合筛选条件的记录' : '暂无排行数据');
	} else {
		const fragment = document.createDocumentFragment();
		filtered.forEach((entry, index) => {
			const row = document.createElement('tr');
			const name = document.createElement('th');
			name.scope = 'row';
			const label = document.createElement('span');
			label.className = 'rank-row-label';
			const number = cell('span', String(index + 1));
			number.className = 'rank-number';
			number.setAttribute('aria-hidden', 'true');
			label.append(number, cell('span', entry.label));
			name.append(label);
			row.append(name, cell('td', bytes(entry.down)), cell('td', bytes(entry.up)), cell('td', bytes(entry.up + entry.down)));
			fragment.append(row);
		});
		rows.replaceChildren(fragment);
	}
	byId('rank-info').textContent = snapshot.partial
		? '活跃连接超过采样上限，排行只包含已采样的连接。'
		: '排行只统计采样到的连接，短连接的流量仍会计入总量。';
}

function render(next) {
	snapshot = next;
	byId('login').hidden = true;
	byId('dashboard').hidden = false;
	updateStatus(next.status, next.message);
	paintSummary(next);
	drawChart();
	paintHistory();
	paintRankings();
}

async function refresh() {
	if (busy || document.hidden)
		return;
	busy = true;
	try {
		const response = await fetch('api/snapshot', { cache: 'no-store' });
		if (response.status === 401) {
			const expired = !byId('dashboard').hidden;
			showLogin(expired ? '登录已过期，请从路由器的服务菜单重新打开面板。' : '');
		} else if (response.ok) {
			render(await response.json());
		} else if (byId('dashboard').hidden) {
			showLogin('采集器正在启动，请稍候或从服务菜单重新打开。');
		} else {
			updateStatus('error', '');
		}
	} catch {
		if (byId('dashboard').hidden)
			showLogin('暂时无法连接采集器，请检查路由器。');
		else
			updateStatus('error', '');
	} finally {
		busy = false;
	}
}

function setTheme(dark) {
	document.documentElement.dataset.theme = dark ? 'dark' : 'light';
	byId('theme').setAttribute('aria-pressed', String(dark));

	drawChart();
}

for (const button of document.querySelectorAll('[data-hours]')) {
	button.addEventListener('click', () => {
		for (const item of document.querySelectorAll('[data-hours]'))
			item.setAttribute('aria-pressed', String(item === button));
		hours = Number(button.dataset.hours);
		drawChart();
		paintHistory();
	});
}
for (const button of document.querySelectorAll('[data-dimension]')) {
	button.addEventListener('click', () => {
		for (const item of document.querySelectorAll('[data-dimension]'))
			item.setAttribute('aria-pressed', String(item === button));
		dimension = Number(button.dataset.dimension);
		paintRankings();
	});
}
for (const button of document.querySelectorAll('[data-sort]')) {
	button.addEventListener('click', () => {
		descending = sort === button.dataset.sort ? !descending : true;
		sort = button.dataset.sort;
		paintRankings();
	});
}
for (const link of document.querySelectorAll('.sidebar nav a')) {
	link.addEventListener('click', () => {
		document.querySelector('.sidebar nav [aria-current]')?.removeAttribute('aria-current');
		link.setAttribute('aria-current', 'location');
	});
}
byId('rank-search').addEventListener('input', paintRankings);
byId('history-details').addEventListener('toggle', paintHistory);
byId('trend-chart').addEventListener('pointermove', drawChart);
byId('trend-chart').addEventListener('pointerleave', () => drawChart());
new ResizeObserver(() => drawChart()).observe(document.querySelector('.chart-frame'));
byId('theme').addEventListener('click', () => {
	const dark = document.documentElement.dataset.theme !== 'dark';
	try { localStorage.setItem('neko-theme', dark ? 'dark' : 'light'); } catch {}
	setTheme(dark);
});
byId('logout').addEventListener('click', async () => {
	try {
		const response = await fetch('api/logout', { method: 'POST' });
		if (response.ok)
			showLogin('已退出，请从路由器的服务菜单重新打开面板。');
	} catch {
		updateStatus('error', '');
	}
});
byId('config-link').href = routerURL('/config');
let preferredDark = matchMedia('(prefers-color-scheme: dark)').matches;
try {
	const saved = localStorage.getItem('neko-theme');
	if (saved)
		preferredDark = saved === 'dark';
} catch {}
setTheme(preferredDark);

async function openPanel() {
	const ticket = new URLSearchParams(location.hash.slice(1)).get('ticket');
	if (ticket) {
		history.replaceState(null, '', location.pathname);
		try {
			const response = await fetch('api/login', { method: 'POST', body: ticket });
			if (!response.ok)
				showLogin('这次打开面板的凭证已过期，请从服务菜单重新打开。');
		} catch {
			showLogin('暂时无法连接采集器，请检查路由器。');
		}
	}
	await refresh();
	setInterval(refresh, 5000);
	document.addEventListener('visibilitychange', () => { if (!document.hidden) void refresh(); });
}

void openPanel();
