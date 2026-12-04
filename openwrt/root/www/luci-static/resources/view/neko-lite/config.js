'use strict';
'require form';
'require view';

return view.extend({
	render: function() {
		const map = new form.Map('neko-lite', 'Neko Lite 采集设置', '连接本机 Mihomo / OpenClash，使用路由器 LAN 地址打开独立面板。');
		const section = map.section(form.NamedSection, 'main', 'collector', '采集服务');
		section.tab('collector', '采集服务');
		section.tab('history', '历史存储');

		const enabled = section.taboption('collector', form.Flag, 'enabled', '启用采集');
		enabled.rmempty = false;

		const port = section.taboption('collector', form.Value, 'port', 'Mihomo 控制端口', '填写 OpenClash 或 Mihomo 的控制器端口。');
		port.datatype = 'port';
		port.rmempty = false;
		port.default = '9090';

		const secret = section.taboption('collector', form.Value, 'secret', 'Mihomo 控制密钥', '如果本机控制器未设置密钥，可留空。');
		secret.password = true;

		const interval = section.taboption('collector', form.Value, 'interval', '采样间隔（秒）');
		interval.datatype = 'range(2,60)';
		interval.rmempty = false;
		interval.default = '5';

		const webport = section.taboption('collector', form.Value, 'webport', 'Web UI 端口', '只监听路由器 LAN 的 IPv4 地址。');
		webport.datatype = 'range(1024,65535)';
		webport.rmempty = false;
		webport.default = '3088';

		const persist = section.taboption('history', form.Flag, 'persist', '启用历史存储', '默认写入本地存储，每 5 分钟及正常停止时保存。磁盘不可用时暂停入库。');
		persist.rmempty = false;
		persist.default = '1';

		const path = section.taboption('history', form.Value, 'history_dir', '存储目录',
			'输入绝对路径，例如 /mnt/sda1/neko-lite。改目录后，可手动把原目录里的历史文件复制到新目录。');
		path.default = '/etc/neko-lite';
		path.rmempty = false;
		path.depends('persist', '1');
		path.validate = function(sectionId, value) {
			const valid = /^\/[^\x00-\x1f]+$/.test(value) && !value.split('/').some(part => part === '..' || part === '.');
			return valid || '请输入有效的绝对路径，且目录中不要包含 . 或 ..。';
		};

		const mount = section.taboption('history', form.Value, 'history_mount', '要求挂载点',
			'可选。带指定挂载点的目录仅在磁盘挂载后写入。/mnt 和 /media 下默认识别第一层目录为挂载点。');
		mount.depends('persist', '1');
		mount.rmempty = true;
		mount.validate = function(sectionId, value) {
			if (!value) return true;
			const valid = path.validate(sectionId, value);
			if (valid !== true) return valid;
			const normalize = input => '/' + input.split('/').filter(Boolean).join('/');
			const parent = normalize(value);
			const dir = normalize(path.formvalue(sectionId) || path.default);
			return dir === parent || dir.startsWith(parent + '/') || '存储目录必须位于指定的挂载点内。';
		};

		const quota = section.taboption('history', form.Value, 'storage_mib', '历史存储上限（MiB）',
			'适用于本插件的流量历史文件。接近上限时先清理最旧的归档，其他文件不参与清理。');
		quota.datatype = 'and(uinteger,range(1,512))';
		quota.rmempty = false;
		quota.default = '16';
		quota.depends('persist', '1');

		const retention = section.taboption('history', form.ListValue, 'retention_days', '自动清理周期',
			'到期自动清理。最近一天保留 5 分钟数据，较早的数据按小时汇总。');
		retention.value('1', '最近 24 小时');
		retention.value('30', '最近 30 天（约 1 个月）');
		retention.value('60', '最近 60 天（约 2 个月）');
		retention.value('90', '最近 90 天（约 3 个月）');
		retention.default = '1';
		retention.rmempty = false;
		retention.depends('persist', '1');

		return map.render();
	}
});
