# Neko Lite 0.5

Neko Lite 是面向 OpenWrt 的轻量流量面板。一个 Go 进程采集本机 Mihomo / OpenClash。独立面板默认使用简体中文，复用上游 Neko Master 的概览、规则、域名、地区、代理、设备和健康页面组件。规则页包含流量环图、规则联动热门域名、链路流向和关联域名／IP 明细。域名页包含 Top 10／20／50／100 图表、搜索、排序和展开详情。

## 安装或升级

安装包适用于使用 `opkg` 的 OpenWrt 24.10 / iStoreOS 24.10。先确认路由器架构。

```sh
cat /etc/openwrt_release
opkg print-architecture
```

把对应架构的 IPK 上传到路由器 `/tmp` 并安装。例如固件报告的架构为 `aarch64_generic` 时：

```sh
opkg install /tmp/luci-app-neko-lite_0.5.1-r1_aarch64_generic.ipk
```

- 打开 **服务 → Neko Lite → 采集设置**。首次安装时，填写本机 Mihomo 控制端口与密钥，启用采集并保存应用。程序从 `127.0.0.1` 读取 Mihomo API。
- 打开 **服务 → Neko Lite → 打开面板**。浏览器会在新标签页打开独立 Web UI，默认地址为 `http://<路由器-LAN-IP>:3088/neko-lite/`。通过 LuCI 发放短时登录凭证，登录后可直接访问该地址；会话有效期为 12 小时。
- 升级保留现有 UCI 设置和已记录的趋势。已有的 0.4 流量明细会继续读取。新增长期归档从启用较长保留期开始累计。
- Web UI 端口可配置，只绑定路由器 LAN 的 IPv4 地址，安装包不修改防火墙。LuCI 设置用于管理采集，独立站点用于查询流量。

## 历史存储

在 **服务 → Neko Lite → 采集设置 → 历史存储** 配置：

- **存储目录**默认为 `/etc/neko-lite`。可填写外接盘上的绝对路径，例如 `/mnt/sda1/neko-lite`。如挂载位置不同，可单独指定**要求挂载点**。对 `/mnt` 和 `/media`，默认使用其下第一级目录作为挂载点。磁盘未挂载时，实时速率继续显示，历史暂停入库。面板会提示存储不可用，挂载恢复后继续记录。
- **历史存储上限**默认为 16 MiB，可设为 1–512 MiB。上限适用于目录内由 Neko Lite 管理的历史文件。空间不足时先清理最旧的归档，保留新记录。收紧上限时，原文件在原子替换完成前仍占用空间。
- **自动清理周期**可选 24 小时、30、60 或 90 天，默认 24 小时。最近 24 小时的流量趋势和明细仍以 5 分钟为粒度；启用较长周期时，完成的小时会单独压缩归档。较早的日期可在时间选择器查询到，流量、域名、IP、设备、规则、节点关联按小时汇总，健康历史每小时保留一条记录。
- 默认每 5 分钟及正常停止时写盘。近期数据按小时分文件保存，查询时从磁盘读取。采集进程仅保留当前写入缓冲和少量总量计数，落盘后释放明细，以免常驻全天历史。较旧的明细受配置容量及采样上限影响。小时档案因样本过多而达到单档上限时，优先保留高流量的关联，面板会提示采样受限。
- 切换存储目录后，插件会读取新目录的数据。如果要迁移，先正常停止 Neko Lite，再将原目录的 `history.json`、`neko-recent-*.json.gz` 和 `neko-hour-*.json.gz`（老版本还有 `history.json.details.gz`） 复制到已挂载的新目录，然后保存采集设置。UCI 设置和 Web UI 登录密钥仍在原位置。

## 采集与占用

- 每 5 秒（可配置）查询一次本机 Mihomo。网关累计计数用于总流量和速率。短于采集周期的连接可能只计入总流量。当前支持一个本机 Mihomo 采集源。
- 地区来自 Mihomo 上报，或使用 OpenClash 已安装的 `/etc/openclash/Country.mmdb`。也识别 `/etc/mihomo/Country.mmdb` 和 `/usr/share/mihomo/Country.mmdb`。
- `/var/run/neko-lite` 保存运行快照和面板地址。可用 `logread -e neko-lite` 查看采集或落盘异常。

## 从源码构建

实机验证使用 iStoreOS 24.10.4 ARM64。其他架构的实测构建文件大小列在发行页的 `SIZES.tsv`。

源码构建需要 Node.js 20.19+ 或 22.12+、Go 1.25+ 和 Python 3。Vite 构建出的静态资源由 Go 嵌入可执行文件，路由器运行 Go 程序即可。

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
