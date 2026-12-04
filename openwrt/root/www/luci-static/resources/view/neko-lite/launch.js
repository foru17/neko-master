'use strict';
'require view';
'require rpc';

const address = rpc.declare({ object: 'luci.neko-lite', method: 'web', expect: { '': {} }, reject: true });
const authorize = rpc.declare({ object: 'luci.neko-lite', method: 'launch', expect: { '': {} }, reject: true });
const opening = new URLSearchParams(location.search).get('open') === '1';

async function copyAddress(field, button) {
	if (navigator.clipboard?.writeText) {
		try {
			await navigator.clipboard.writeText(field.value);
			return true;
		} catch {}
	}

	field.focus({ preventScroll: true });
	field.select();
	try {
		if (typeof document.execCommand === 'function' && document.execCommand('copy')) {
			button.focus({ preventScroll: true });
			return true;
		}
	} catch {}
	return false;
}

return view.extend({
	load: async function() {
		try {
			if (!opening)
				return await address();
			const grant = await authorize();
			if (grant.url) {
				location.replace(grant.url);
				return { redirecting: true };
			}
		} catch {}
		return {};
	},

	render: function(result) {
		const online = Boolean(result.url);
		const status = online ? '面板已启动' : result.redirecting ? '正在打开' : '面板未启动';
		const launchPath = L.url('admin/services/neko-lite/launch');
		const configPath = L.url('admin/services/neko-lite/config');
		const header = E('div', { class: 'neko-lp-heading' }, [
			E('div', { class: 'neko-lp-identity' }, [
				E('img', {
					class: 'neko-lp-logo',
					src: L.resource('view/neko-lite/launcher-icon.png'),
					alt: '',
					width: '48',
					height: '48'
				}),
				E('div', {}, [
					E('h2', { id: 'neko-lp-title' }, ['Neko Lite']),
					E('p', {}, ['独立流量面板'])
				])
			]),
			E('span', { class: 'neko-lp-status', 'data-state': online ? 'ready' : 'pending' }, [
				E('span', { class: 'neko-lp-dot', 'aria-hidden': 'true' }),
				status
			])
		]);
		let body;
		if (online) {
			const field = E('input', {
				class: 'neko-lp-address',
				id: 'neko-lp-address',
				type: 'text',
				readonly: 'readonly',
				spellcheck: 'false',
				dir: 'ltr'
			});
			field.value = result.url;
			const feedback = E('span', { class: 'neko-lp-feedback', role: 'status' });
			const copyLabel = E('span', {}, ['复制地址']);
			const copy = E('button', {
				class: 'neko-lp-action neko-lp-secondary',
				type: 'button',
				command: '--copy',
				commandfor: 'neko-lp-address'
			}, copyLabel);
			let resetFeedback;
			const handleCopy = async () => {
				const copied = await copyAddress(field, copy);
				clearTimeout(resetFeedback);
				feedback.textContent = copied ? '地址已复制' : '地址已选中，可手动复制';
				copyLabel.textContent = copied ? '已复制' : '复制地址';
				resetFeedback = setTimeout(() => {
					feedback.textContent = '';
					copyLabel.textContent = '复制地址';
				}, 3000);
			};
			if ('CommandEvent' in window) {
				field.addEventListener('command', (event) => {
					if (event.command === '--copy' && event.source === copy)
						void handleCopy();
				});
			} else {
				copy.addEventListener('click', handleCopy);
			}
			const launch = E('a', {
				class: 'neko-lp-action neko-lp-primary neko-launch',
				href: launchPath + '?open=1',
				target: '_blank',
				rel: 'noopener'
			}, ['打开面板', E('span', { class: 'neko-lp-arrow', 'aria-hidden': 'true' }, ['↗'])]);
			body = E('div', { class: 'neko-lp-body' }, [
				E('div', { class: 'neko-lp-endpoint' }, [
					E('div', { class: 'neko-lp-label-row' }, [
						E('label', { for: 'neko-lp-address' }, ['Web UI 地址']),
						feedback
					]),
					field
				]),
				E('div', { class: 'neko-lp-actions' }, [copy, launch])
			]);
		} else {
			const notice = result.redirecting ? '正在跳转到独立面板。' :
				opening ? '本次打开失败，请回到入口重试。' : '请在采集设置中启用服务，并确认 LAN 已配置 IPv4 地址。';
			body = E('div', { class: 'neko-lp-body' }, [
				E('p', { class: 'neko-lp-notice', role: 'status' }, [notice]),
				result.redirecting ? E('span') : E('div', { class: 'neko-lp-actions' }, [
					E('a', { class: 'neko-lp-action neko-lp-primary', href: opening ? launchPath : configPath }, [
						opening ? '返回入口' : '前往采集设置'
					])
				])
			]);
		}

		return E('div', { class: 'neko-lp-shell' }, [
			E('link', { rel: 'stylesheet', href: L.resource('view/neko-lite/launcher.css') }),
			E('section', { class: 'neko-lp-card', 'aria-labelledby': 'neko-lp-title' }, [header, body])
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
