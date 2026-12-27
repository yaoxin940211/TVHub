# TVHub · 家庭直播与影视点播

在一台电脑上运行 TVHub，家里的手机、平板和电视就能共用直播频道、节目单和点播片库。服务把订阅索引保存在本机 SQLite 中，播放时按需转发视频。网页可以直接观看，也可以连接 VLC、APTV 或支持 Emby 接口的客户端。

[使用指南](docs/guide.md) · [媒体分流](docs/guide.md#按出站源端口分流) · [Linux、macOS 与 Docker](docs/platforms.md) · [版本记录](CHANGELOG.md) · [打包与发布](docs/releasing.md)

> **仅在可信局域网使用。** 默认监听所有 IPv4 网卡的 3000 端口，使用 HTTP。网页观看、直播订阅和媒体链接可免登录访问。请勿将端口映射到公网。首次启动会自动连接内置来源并建立索引，请仅使用有权访问和保存的内容。

[下载 TVHub v1.3.0](https://github.com/yaoxin940211/TVHub/releases/tag/v1.3.0) · 本版新增手机下载中心后台排队、TVBox 多仓订阅、片库过滤和媒体双出口重试。升级前请查看[版本记录与升级说明](CHANGELOG.md)。

## 快速开始

### Windows x64 便携版

1. 从[最新稳定版](https://github.com/yaoxin940211/TVHub/releases/latest)的附件中选择文件名以 `Windows-x64-Lite.zip` 结尾的包。它包含 Node.js、FFmpeg 和 FFprobe，无需另装依赖。
2. 将整个 `TVHub` 文件夹解压到可写目录，双击 `start.cmd`。保持窗口运行，浏览器会自动打开点播页。
3. 在服务电脑上打开[管理后台](http://127.0.0.1:3000/admin)，用 `admin` 和 `data/initial-admin.txt` 中的随机密码登录，随后修改密码。
4. 在[运行状态](http://127.0.0.1:3000/admin#runtime)查看采集和检测进度。首次启动时频道可能暂时为空。需要停止时按 Ctrl+C 或双击 `stop.cmd`。

### Windows 自动升级

从 v1.1.0 起，服务电脑每次运行 `start.cmd` 时会检查 [GitHub 最新稳定版](https://github.com/yaoxin940211/TVHub/releases/latest)。仅发现更高版本时下载 Lite 整包，核对 SHA-256 和版本后原地升级，再启动服务。检查、下载或校验失败时继续使用本地版本。运行中的服务不会被自动重启。其他设备刷新网页即可。

- **已安装 v1.0.0 或 v1.0.1**　先停止服务并备份数据。将发布附件中以 `Windows-x64-Updater.zip` 结尾的小包解压到旧版 `start.cmd` 旁，双击 `update.cmd`，升级完成后运行 `start.cmd`。只需要安装一次升级工具。
- **后台更新提醒**　登录管理后台，在“媒体管理”旁查看服务版本，点击“检查更新”可立即查询 GitHub 最新稳定版。服务启动后会在后台检查一次，此后每 24 小时检查一次。检查本身不会下载、安装或重启服务。
- **一键升级**　在服务电脑上通过 `http://127.0.0.1:3000/admin` 登录便携版（自定义端口请相应替换）。发现新版本后，备份数据并点击“一键升级”确认。下载和校验期间服务保持运行，安装时会中断播放和下载。升级后服务在原端口后台运行，请重新登录管理后台。要停止后台服务可运行 `stop.cmd`。若文件替换失败或新版启动后立即退出，升级工具会尝试恢复并启动旧版。
- **手动检查与升级**　运行 `update.cmd /check` 只看版本。手动升级请先运行 `stop.cmd`，再双击 `update.cmd`。设置环境变量 `TVHUB_AUTO_UPDATE=0` 可关闭自动检查。
- **本地文件**　保留 `data/`、`downloads/`、自定义下载目录和 `start.cmd` 中的端口。请将其他自定义启动逻辑放在单独脚本中。升级时请勿关闭窗口。若断电造成升级中断，保留 `.tvhub-rollback/`，按下文迁移数据到新目录。

### Linux、macOS 与 Docker

从[版本附件](https://github.com/yaoxin940211/TVHub/releases)选择和设备匹配的 `Lite.tar.gz`。Linux 支持 x64、ARM64，macOS 支持 Intel 和 Apple Silicon。解压后在 TVHub 目录运行 `./start.sh`（Linux）或 `./start.command`（macOS）。这四个便携包内置 Node.js、FFmpeg 和 FFprobe。通用 `Server.tar.gz` 仍使用系统依赖。

Docker 镜像 `ghcr.io/yaoxin940211/tvhub` 同时支持 `linux/amd64` 和 `linux/arm64`，推荐选择明确的版本标签。也可在独立源码目录运行 `docker compose -p tvhub-home up -d --build`。选择包、校验、配置端口和持久卷的方法见[跨平台运行说明](docs/platforms.md)。跨平台免安装包和镜像从 [v1.2.0](https://github.com/yaoxin940211/TVHub/releases/tag/v1.2.0) 起提供。

### 从源码运行

准备 Node.js 22.16 或更高版本（含 npm）。克隆仓库后进入项目根目录，或解压源码包后进入 `TVHub-Source`，运行以下命令。

```sh
npm ci
npm start
```

`npm start` 会检查类型、构建前端并启动服务。在 Windows 上也可以双击根目录的 `start.cmd`。首次登录方式与便携版相同。

Windows 源码版可运行 `.\restart.cmd` 重启本目录的计划任务或手动启动的服务。用 `.\restart.cmd --check` 只检查配置，详见[启动与重启说明](docs/guide.md)。

- **Windows x64**　首次启动会从 [GyanD 的 GitHub 发布页](https://github.com/GyanD/codexffmpeg/releases/tag/8.0.1) 下载约 101 MiB 的 Essentials 压缩包，校验 SHA-256 后将 FFmpeg 和 FFprobe 安装到项目的 `runtime/`。后续启动会校验并复用这两个文件，缺失或版本不符时自动重新下载。无需修改系统 PATH。
- **无法连接 GitHub 时**　可在其他电脑上下载同一版本的 `ffmpeg-8.0.1-essentials_build.zip`，将其中 `bin/` 下的 `ffmpeg.exe` 和 `ffprobe.exe` 放入 `runtime/` 后重试。
- **其他平台**　请自行安装 FFmpeg 和 FFprobe，确保终端能执行 `ffmpeg -version` 和 `ffprobe -version`。

## 开始观看

| 入口 | 用法 |
| --- | --- |
| [影视点播](http://127.0.0.1:3000/) | 默认首页。按片名、演员或导演搜索，选择线路与分集。自动选线优先播放[电脑或手机下载中心已有的成片](docs/guide.md#点播缓存)。 |
| [电视直播](http://127.0.0.1:3000/?view=0) | 按分类或频道名查找，查看节目单、收藏频道、手动或自动换线。 |
| [下载到手机](docs/guide.md#下载到手机) | 点播页点「下载到手机」，可一次选择多集。在顶部「手机下载中心」查看进度，逐集保存 MP4 后可离线观看。 |
| [下载管理](http://127.0.0.1:3000/vod?downloads=1) | 在服务电脑上管理下载队列、追剧、限速及保存目录。[电脑下载](docs/guide.md#下载视频)支持 MP4、未加密 HLS 和标准 AES-128 TS 点播。 |
| [管理后台](http://127.0.0.1:3000/admin) | 导入 M3U、TXT、XMLTV 或苹果 CMS V10 订阅，从 [TVBox 多仓](docs/guide.md#多仓订阅) 自动提取点播源和直播源，也可[导入或导出来源文件](docs/guide.md#分享和导入来源文件)、[设置片库过滤规则](docs/guide.md#成人影片显示设置)、管理观看账号与缓存。 |

**连接其他设备**　打开后台的「客户端」，选择实际使用的网卡并复制局域网地址。手机和电视需连接同一网络，防火墙仅允许可信专用网络访问。

- VLC 或 APTV 使用 `/live.m3u` 订阅直播，节目单地址为 `/epg.xml`。
- [Infuse 和 VidHub](docs/guide.md#infuse-与-vidhub) 等客户端可添加 Emby 服务器，填写服务电脑的 IPv4 地址和端口。初始观看账号为 `home`，密码见 `data/initial-viewer.txt`。网页使用同一账号登录后，可与会上报进度的客户端续播。
- 支持 HLS 和 MP4 直放，未提供实时转码或 DRM 播放。设备需要支持对应编码。详见[客户端配置与限制](docs/guide.md#手机平板与电视)。

## 配置与数据

### 启动、下载与网络环境变量

如服务已启动，请先停止。在 TVHub 目录打开 PowerShell，设置所需变量后在同一窗口启动服务。例如，仅允许本机访问并切换到 3100 端口时，运行以下命令。

```powershell
$env:TVHUB_LOCAL_ONLY = '1'
$env:PORT = '3100'
.\start.cmd
```

上述设置仅在当前 PowerShell 窗口及其启动的进程中生效。另行双击 `start.cmd` 不会继承这些设置。

| 环境变量 | 默认行为 | 设置方法 |
| --- | --- | --- |
| `PORT` | 监听 `3000` 端口 | 指定 1 至 65535 之间的可用端口。访问时同步修改网址中的端口。 |
| `TVHUB_LOCAL_ONLY` | 监听所有 IPv4 网卡 | 设为 `1` 时仅监听 `127.0.0.1`，其他设备无法连接。 |
| `TVHUB_DOWNLOAD_DIRS` | 仅允许使用 `downloads/` | 添加可选的下载根目录。Windows 用英文分号分隔，如 `D:\视频;E:\电影`，Linux 和 macOS 用冒号分隔。启动后在「下载管理 → 设置」中选择，仅影响新任务。 |
| `TVHUB_DOWNLOAD_THREADS` | 每集最多 24 路并发 | 设为 1 至 32 的整数，限制每集同时下载的 HLS 分片或 MP4 分块数。无效值回退到 24。同时下载的集数在「下载管理 → 设置」中调整。 |
| `TVHUB_BLOCKED_IPS` | 使用内置黑名单 | 用英文逗号分隔要追加屏蔽的 IPv4 或 IPv6 地址，适用于[直播、点播和下载](docs/guide.md#电视直播)。 |
| `TVHUB_OUTBOUND_PORT_RANGE` | 由系统分配源端口 | 指定服务端出站 TCP 源端口段，如 `34000-34999`，方便路由器分流。 |
| `TVHUB_MEDIA_PORT_RANGES` | 不切换出口 | 直播、点播、测速和下载使用两个独立的 TCP 源端口段，如 `35000-35999,36000-36999`，先尝试第一段。 |
| `TVHUB_NO_BROWSER` | 便携版启动时打开浏览器 | 设为 `1` 可跳过。任何非空值（包括 `0`）都会跳过，恢复自动打开请移除该变量。 |
| `TVHUB_AUTO_UPDATE` | 服务每日检查更新，便携版启动时自动升级 | 设为 `0` 关闭自动检查和启动升级，仍可在管理后台手动检查或运行 `update.cmd`。 |

### 按出站源端口分流

一般家庭网络无需配置。路由器可按 TVHub 主机的 IP 和出站源端口选择网络出口。只需识别 TVHub 流量时设置通用端口段。希望播放或下载失败时换出口重试，可单独设置两个媒体端口段。两项同时启用时，媒体使用专用端口段，订阅、采集、海报和版本检查使用通用段。三个区间不能重叠。

局域网设备仍通过 `PORT` 访问 TVHub。详见[媒体双出口重试与 OpenClash 示例](docs/guide.md#媒体双出口重试)，包括 Windows 源码版的 `media-ports.txt`、验证步骤和关闭方法。

### Fake IP 与备用 DNS

两项默认关闭，域名解析正常时无需设置。如需启用，请按情况选择一项，在运行 `.\start.cmd` 前执行对应命令。

| 适用情况 | PowerShell 命令 | 生效范围 |
| --- | --- | --- |
| 本机可信隧道接管 `198.18.x.x` 并将公网域名解析到该网段 | `$env:TVHUB_TRUST_FAKE_IP = '1'` | 仅允许 HTTPS 443 连接使用该网段的解析结果。停用隧道时请取消设置并重启服务。 |
| `198.18.x.x` 虚拟地址不可达，或域名解析反复超时 | `$env:TVHUB_FAKE_IP_DNS = 'alidns'` | 系统仅返回该网段、解析超过 1.5 秒或出现 `EAI_AGAIN` 时，通过 HTTPS 向阿里公共 DNS 查询域名，仅使用返回的公网 IPv4，不修改系统 DNS。 |

两种方式都保留 HTTPS 证书校验。详见[使用指南](docs/guide.md#检测与边界)。

### 数据目录与迁移

| 目录 | 内容与维护 |
| --- | --- |
| `data/` | 片库、来源、账号、观看进度和缓存。点播缓存按需占用，默认上限 50 GB，可在后台调整或清理。 |
| `downloads/` | 下载队列与默认保存目录。选用其他下载目录后，队列数据库仍保存在这里。 |
| `release/` | 本机生成的压缩包和校验文件，按版本分目录保存。 |

手动迁移时先停止服务，备份整个 `data/`、`downloads/` 和其他下载目录。在新目录中恢复数据后再启动，已有下载需保留原保存路径和对应的 `TVHUB_DOWNLOAD_DIRS` 配置。不要让两个服务共用同一个数据库。

## 开发与打包

项目使用 Vue 3、TypeScript、Vite、Express 和 SQLite。服务入口为 [src/server.ts](src/server.ts)，前端入口为 [src/main.ts](src/main.ts)，测试位于 [test/](test/)。按功能查找代码、选择测试和隔离本地数据，请参阅 [AI 开发指南](AGENTS.md)。

| 命令 | 用途 |
| --- | --- |
| `npm run doctor` | 检查开发环境和端口，保留正在运行的服务。 |
| `npm run dev` | 本机 3100 端口预览。每次使用独立的 `.dev/run-*`、离线样例和 Vite 热更新。 |
| `npm run check` | 类型检查、ESLint 和快速测试。 |
| `npm run test:ui` | 在隔离的浏览器中验证页面与下载。首次先执行 `npx playwright install chromium`。 |
| `npm run pack:unix` | 在 Linux 或 macOS 上构建当前系统和处理器对应的免安装包。 |
| `npm run pack:server` | 构建跨平台服务包和 SHA-256 校验文件。 |
| `npm test` | 运行自动化测试，包含临时数据库和合成媒体测试。 |
| `npm run build` | 检查类型并构建前端到 `dist/`。 |
| `npm run serve` | 使用已有前端构建启动服务。 |
| `npm run setup:ffmpeg` | 在 Windows x64 上预先下载或校验 FFmpeg 和 FFprobe。 |
| `npm run release` | 在 Windows x64 上执行测试、构建并生成 Lite 便携包、升级工具、跨平台服务包、源码包和 SHA-256 校验文件。 |

对 `main` 的改动通过 PR 合入。GitHub Actions 在 PR 中构建各平台的包和双架构镜像，使用临时仓库演练发布。推送与主分支项目版本一致的 `v` 标签后自动发布到 GitHub Releases 和 GHCR。版本更新、打标签和本地验证步骤见[发布指南](docs/releasing.md)。

## 来源与第三方组件

内置订阅和台标来源见[使用指南](docs/guide.md#检测与边界)。可在后台停用或移除来源。便携包中的 `licenses/` 包含运行时和第三方依赖说明，相关标志归各自权利人所有。
