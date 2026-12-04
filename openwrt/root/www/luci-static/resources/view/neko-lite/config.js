'use strict';
'require form';
'require view';

return view.extend({
	render: function() {
		const map = new form.Map('neko-lite', 'Neko Lite 采集设置', '连接本机 Mihomo / OpenClash，使用路由器 LAN 地址打开独立面板。');
		const section = map.section(form.NamedSection, 'main', 'collector', '采集服务');

		const enabled = section.option(form.Flag, 'enabled', '启用采集');
		enabled.rmempty = false;

		const port = section.option(form.Value, 'port', 'Mihomo 控制端口', '填写 OpenClash 或 Mihomo 的控制器端口。');
		port.datatype = 'port';
		port.rmempty = false;
		port.default = '9090';

		const secret = section.option(form.Value, 'secret', 'Mihomo 控制密钥', '如果本机控制器未设置密钥，可留空。');
		secret.password = true;

		const interval = section.option(form.Value, 'interval', '采样间隔（秒）');
		interval.datatype = 'range(2,60)';
		interval.rmempty = false;
		interval.default = '5';

		const webport = section.option(form.Value, 'webport', 'Web UI 端口', '只监听路由器 LAN 的 IPv4 地址。');
		webport.datatype = 'range(1024,65535)';
		webport.rmempty = false;
		webport.default = '3088';

		const persist = section.option(form.Flag, 'persist', '持久化 24 小时趋势', '汇总数据每隔 15 分钟保存，正常停止时也会保存。');
		persist.rmempty = false;
		persist.default = '1';

		return map.render();
	}
});
