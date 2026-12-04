# Neko Lite 0.3

Neko Lite 是面向 OpenWrt 的轻量流量面板。一个 Go 进程采集本机 Mihomo / OpenClash。独立面板复用 Neko Master 原版标志、主题、统计卡、流量／网速趋势和热门域名、代理、地区组件。默认使用简体中文。详情页读取路由器本地的采样排行。

## 安装或升级

安装包适用于使用 `opkg` 的 OpenWrt 24.10 / iStoreOS 24.10。先确认路由器架构。

```sh
cat /etc/openwrt_release
opkg print-architecture
```

把对应架构的 IPK 上传到路由器 `/tmp` 并安装。例如固件报告的架构为 `aarch64_generic` 时：

```sh
opkg install /tmp/luci-app-neko-lite_0.3.0-r3_aarch64_generic.ipk
```

- 打开 **服务 → Neko Lite → 采集设置**。首次安装时，填写本机 Mihomo 控制端口与密钥，启用采集并保存应用。程序从 `127.0.0.1` 读取 Mihomo API。
- 打开 **服务 → Neko Lite → 打开面板**。浏览器会在新标签页打开独立 Web UI，默认地址为 `http://<路由器-LAN-IP>:3088/neko-lite/`。通过 LuCI 发放短时登录凭证，登录后可直接访问该地址；会话有效期为 12 小时。
- 从 0.1 或 0.2 升级会保留现有 UCI 设置和 24 小时趋势。本版本将 LuCI 入口从「状态」移至「服务」。
- Web UI 端口可配置，只绑定路由器 LAN 的 IPv4 地址，安装包不修改防火墙。LuCI 设置用于管理采集，独立站点用于查询流量。

## 采集与占用

- 每 5 秒（可配置）查询一次本机 Mihomo API。网关累计计数用于计算总量和速率。新增连接计数从 0.3 升级后开始；域名、规则数量和各类排行覆盖最近一小时采样。当前支持单个本机采集源。
- 地区来自 Mihomo 上报，或通过 OpenClash 已安装的 `/etc/openclash/Country.mmdb` 查询目标 IP。也识别 `/etc/mihomo/Country.mmdb` 和 `/usr/share/mihomo/Country.mmdb`。
- 趋势以 5 分钟为粒度保留 24 小时。样本存档位于 `/etc/neko-lite/history.json`，单文件硬上限为 32 KiB，替换期间新旧文件合计最多 64 KiB。采集时每 15 分钟保存，正常停止也会保存。
- 运行快照位于 `/var/run/neko-lite`。快照上限是 48 KiB，临时文件与最终文件合计最多 96 KiB，另外有小于 256 字节的面板地址文件。安装包附有各架构的实际文件大小与校验和。
- 可用 `logread -e neko-lite` 查看服务日志。若端口被占用，采集仍可运行，可在采集设置里更换 Web UI 端口。

## 从源码构建

实机使用 iStoreOS 24.10.4 ARM64。IPK 为 3.73 MB，安装文件及采集数据一共占用约 8.74 MB（十进制）。

源码构建需要 Node.js 20.19+ 或 22.12+、Go 1.24+ 和 Python 3。Vite 构建出的静态资源由 Go 嵌入可执行文件，路由器运行 Go 程序即可。

```sh
(cd original-ui && npm ci && npm run build)
mkdir -p web/original
cp -R original-ui/dist/. web/original/
go test ./...
mkdir -p build/bin
for arch in amd64 386 arm64 mips mipsle arm; do
  CGO_ENABLED=0 GOOS=linux GOARCH="$arch" GO386=softfloat GOARM=7,softfloat GOMIPS=softfloat \
    go build -trimpath -ldflags='-s -w -buildid=' -o "build/bin/neko-lite-$arch" .
done
python3 scripts/package.py build/bin build/packages
```

界面组件与采集逻辑来自 [Neko Master](https://github.com/foru17/neko-master/tree/93ca4bcfb790f3c4cef1349926d38462fea60f85)，沿用 MIT 许可。
