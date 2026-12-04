# Neko Lite 0.4

Neko Lite 是面向 OpenWrt 的轻量流量面板。一个 Go 进程采集本机 Mihomo / OpenClash。独立面板默认使用简体中文，复用上游 Neko Master 的概览、规则、域名、地区、代理、设备和健康页面组件。规则页包含流量环图、规则联动热门域名、链路流向和关联域名／IP 明细。域名页包含 Top 10／20／50／100 图表、搜索、排序和展开详情。

## 安装或升级

安装包适用于使用 `opkg` 的 OpenWrt 24.10 / iStoreOS 24.10。先确认路由器架构。

```sh
cat /etc/openwrt_release
opkg print-architecture
```

把对应架构的 IPK 上传到路由器 `/tmp` 并安装。例如固件报告的架构为 `aarch64_generic` 时：

```sh
opkg install /tmp/luci-app-neko-lite_0.4.0-r1_aarch64_generic.ipk
```

- 打开 **服务 → Neko Lite → 采集设置**。首次安装时，填写本机 Mihomo 控制端口与密钥，启用采集并保存应用。程序从 `127.0.0.1` 读取 Mihomo API。
- 打开 **服务 → Neko Lite → 打开面板**。浏览器会在新标签页打开独立 Web UI，默认地址为 `http://<路由器-LAN-IP>:3088/neko-lite/`。通过 LuCI 发放短时登录凭证，登录后可直接访问该地址；会话有效期为 12 小时。
- 升级保留现有 UCI 设置和已记录的趋势。0.4 的域名、设备、代理和规则关联从升级后开始累计。
- Web UI 端口可配置，只绑定路由器 LAN 的 IPv4 地址，安装包不修改防火墙。LuCI 设置用于管理采集，独立站点用于查询流量。

## 采集与占用

- 每 5 秒（可配置）查询一次本机 Mihomo API。网关累计计数用于计算总量和速率。明细聚合最多覆盖最近 24 小时，并按面板选定的窗口计算。短于采集间隔的连接可能只计入总流量。当前支持单个本机 Mihomo 采集源。
- 地区来自 Mihomo 上报，或通过 OpenClash 已安装的 `/etc/openclash/Country.mmdb` 查询目标 IP。也识别 `/etc/mihomo/Country.mmdb` 和 `/usr/share/mihomo/Country.mmdb`。
- 趋势以 5 分钟为粒度保留 24 小时。样本存档位于 `/etc/neko-lite/history.json`，单文件硬上限为 32 KiB，替换期间新旧文件合计最多 64 KiB。明细及每分钟健康记录存于 `history.json.details.gz`，文件上限为 6 MiB，替换期间最多 12 MiB。保留最多 16,384 条明细聚合记录，每个 5 分钟最多 2,048 条。达到上限时优先保留较新的时段，并在面板标明覆盖情况。启用持久化时每 15 分钟和正常停止时保存。
- 运行快照位于 `/var/run/neko-lite`。快照上限是 48 KiB，临时文件与最终文件合计最多 96 KiB，另外有小于 256 字节的面板地址文件。安装包附有各架构的实际文件大小与校验和。
- 可用 `logread -e neko-lite` 查看服务日志。若端口被占用，采集仍可运行，可在采集设置里更换 Web UI 端口。

## 从源码构建

实机验证使用 iStoreOS 24.10.4 ARM64。其他架构的实测构建文件大小列在发行页的 `SIZES.tsv`。

源码构建需要 Node.js 20.19+ 或 22.12+、Go 1.24+ 和 Python 3。Vite 构建出的静态资源由 Go 嵌入可执行文件，路由器运行 Go 程序即可。

```sh
(cd original-ui && npm ci --legacy-peer-deps && npm run build)
mkdir -p web/original/assets
find web/original/assets -type f -delete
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
