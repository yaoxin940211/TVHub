# TVHub · 家庭直播与影视点播

在一台电脑上运行 TVHub，家里的手机、平板和电视就能共用直播频道、节目单和点播片库。服务把订阅索引保存在本机 SQLite 中，播放时按需转发视频。网页可以直接观看，也可以连接 VLC、APTV 或支持 Emby 接口的客户端。

[使用指南](docs/guide.md) · [版本记录](CHANGELOG.md) · [打包与发布](docs/releasing.md)

> **仅在可信局域网使用。** 默认监听所有 IPv4 网卡的 3000 端口，使用 HTTP。网页观看、直播订阅和媒体链接可免登录访问。请勿将端口映射到公网。首次启动会自动连接内置来源并建立索引，请仅使用有权访问和保存的内容。

## 快速开始

### Windows x64 便携版

1. 从发布附件中选择文件名以 `Windows-x64-Lite.zip` 结尾的包。它包含 Node.js、FFmpeg 和 FFprobe，无需另装依赖。
2. 将整个 `TVHub` 文件夹解压到可写目录，双击 `start.cmd`。保持窗口运行，浏览器会自动打开点播页。
3. 在服务电脑上打开[管理后台](http://127.0.0.1:3000/admin)，用 `admin` 和 `data/initial-admin.txt` 中的随机密码登录，随后修改密码。
4. 在[运行状态](http://127.0.0.1:3000/admin#runtime)查看采集和检测进度。首次启动时频道可能暂时为空。需要停止时按 Ctrl+C 或双击 `stop.cmd`。

### Windows 自动升级

从 v1.1.0 起，服务电脑每次运行 `start.cmd` 时会检查 [GitHub 最新稳定版](https://github.com/yaoxin940211/TVHub/releases/latest)。仅发现更高版本时下载 Lite 整包，核对 SHA-256 和版本后原地升级，再启动服务。检查、下载或校验失败时继续使用本地版本。运行中的服务不会被自动重启。其他设备刷新网页即可。

- **已安装 v1.0.0 或 v1.0.1**　先停止服务并备份数据。将发布附件中以 `Windows-x64-Updater.zip` 结尾的小包解压到旧版 `start.cmd` 旁，双击 `update.cmd`，升级完成后运行 `start.cmd`。只需要安装一次升级工具。
- **手动检查与升级**　运行 `update.cmd /check` 只看版本。手动升级请先运行 `stop.cmd`，再双击 `update.cmd`。设置环境变量 `TVHUB_AUTO_UPDATE=0` 可关闭启动检查。
- **本地文件**　保留 `data/`、`downloads/`、自定义下载目录和 `start.cmd` 中的端口。请将其他自定义启动逻辑放在单独脚本中。升级时请勿关闭窗口。若断电造成升级中断，保留 `.tvhub-rollback/`，按下文迁移数据到新目录。

### 从源码运行

准备 Node.js 22.16 或更高版本（含 npm），确保终端能执行 `ffmpeg -version` 和 `ffprobe -version`。克隆仓库后进入项目根目录，或解压源码包后进入 `TVHub-Source`，运行以下命令。

```sh
npm ci
npm start
```

`npm start` 会检查类型、构建前端并启动服务。在 Windows 上也可以双击根目录的 `start.cmd`。首次登录方式与便携版相同。

## 开始观看

| 入口 | 用法 |
| --- | --- |
| [影视点播](http://127.0.0.1:3000/) | 默认首页。按片名、演员或导演搜索，筛选年份、地区和分类，选择线路与分集。 |
| [电视直播](http://127.0.0.1:3000/?view=0) | 按分类或频道名查找，查看节目单、收藏频道、手动或自动换线。 |
| [下载管理](http://127.0.0.1:3000/vod?downloads=1) | 在服务电脑上管理下载队列、追剧、限速及保存目录。 |
| [管理后台](http://127.0.0.1:3000/admin) | 导入 M3U、TXT、XMLTV 或苹果 CMS V10 订阅，管理观看账号、缓存与线路检测。 |

**连接其他设备**　打开后台的「客户端」，选择实际使用的网卡并复制局域网地址。手机和电视需连接同一网络，防火墙仅允许可信专用网络访问。

- VLC 或 APTV 使用 `/live.m3u` 订阅直播，节目单地址为 `/epg.xml`。
- VidHub 等客户端可添加 Emby 服务器，填写服务电脑的 IPv4 地址和端口。初始观看账号为 `home`，密码见 `data/initial-viewer.txt`。网页使用同一账号登录后，可与会上报进度的客户端续播。
- 支持 HLS 和 MP4 直放，未提供实时转码或 DRM 播放。设备需要支持对应编码。详见[客户端配置与限制](docs/guide.md#手机平板与电视)。

## 配置与数据

在启动前设置环境变量。例如，仅允许本机访问并切换到 3100 端口时，在 PowerShell 中运行以下命令。

```powershell
$env:TVHUB_LOCAL_ONLY = '1'
$env:PORT = '3100'
.\start.cmd
```

| 目录 | 内容与维护 |
| --- | --- |
| `data/` | 片库、来源、账号、观看进度和缓存。点播缓存按需占用，默认上限 50 GB，可在后台调整或清理。 |
| `downloads/` | 下载队列与默认保存目录。可用 `TVHUB_DOWNLOAD_DIRS` 增加允许的目录。 |
| `release/` | 本机生成的压缩包和校验文件，按版本分目录保存。 |

手动迁移时先停止服务，备份整个 `data/`、`downloads/` 和其他下载目录。在新目录中恢复数据后再启动，已有下载需保留原保存路径。不要让两个服务共用同一个数据库。

## 开发与打包

项目使用 Vue 3、TypeScript、Vite、Express 和 SQLite。服务入口为 [src/server.ts](src/server.ts)，前端入口为 [src/main.ts](src/main.ts)，测试位于 [test/](test/)。

| 命令 | 用途 |
| --- | --- |
| `npm test` | 运行自动化测试，包含临时数据库和合成媒体测试。 |
| `npm run build` | 检查类型并构建前端到 `dist/`。 |
| `npm run serve` | 使用已有前端构建启动服务。 |
| `npm run release` | 在 Windows x64 上执行测试、构建并生成 Lite 便携包、升级工具、源码包和 SHA-256 校验文件。 |

对 `main` 的改动通过 PR 合入。GitHub Actions 自动测试并试打包，推送与项目版本一致的 `v` 标签后自动发布。版本更新、打标签和本地验证步骤见[发布指南](docs/releasing.md)。

## 来源与第三方组件

内置订阅和台标来源见[使用指南](docs/guide.md#检测与边界)。可在后台停用或移除来源。便携包中的 `licenses/` 包含运行时和第三方依赖说明，相关标志归各自权利人所有。
