# 仓库与版本发布

[返回项目首页](../README.md) · [版本记录](../CHANGELOG.md)

Git 保存代码、锁文件、测试和文档。压缩包作为发布附件单独上传。以下命令在项目根目录的 PowerShell 中运行。

## 通过 PR 更新版本

所有改动通过 PR 合入 `main`。GitHub Actions 先运行类型检查、ESLint 和快速测试，再在 Windows x64、Linux x64 / ARM64、macOS Intel / Apple Silicon 上分别运行完整测试、打包并解压启动。Linux x64 验证 Chromium，macOS ARM64 验证 WebKit 触屏操作。两台 Linux 机器各自构建并运行同架构 Docker 镜像。

在 [Actions](https://github.com/yaoxin940211/TVHub/actions) 的 PR 运行页可下载 `archives-*` 测试包。PR 仅有仓库读取权限。最后一步重新校验附件，把测试过的两份镜像加载到临时环境，推送至运行器回环地址的镜像仓库，并检验双架构索引。此过程不更新 Releases、GHCR 或家庭服务。合并前检查所有平台及演练结果，保留仓库原有的必需检查 `TVHub Windows CI`。

要发布补丁版本（例如从 v1.0.0 升到 v1.0.1），在干净的工作目录中执行以下命令。新增兼容功能用 `minor`，破坏兼容性的变更用 `major`。

```powershell
git switch main
git pull --ff-only origin main
git switch -c release/v1.0.1
npm version patch --no-git-tag-version
```

在 [CHANGELOG.md](../CHANGELOG.md) 中补充日期、改动和升级说明，然后提交并推送分支。

```powershell
git add package.json package-lock.json CHANGELOG.md
git diff --cached
git commit -m "准备发布 TVHub v1.0.1"
git push -u origin release/v1.0.1
```

在 GitHub 创建指向 `main` 的 PR，标题写明版本号。确认检查通过后合并。

## 推送标签自动发布

获取 PR 合入后的提交，核对版本号和提交内容。若之后又有别的 PR 合入，请选定要发布的合并提交，避免带入后续改动。

```powershell
git fetch origin main
git log -1 --oneline origin/main
git show origin/main:package.json
```

确认 `origin/main` 是要发布的提交后再执行以下命令。请将示例版本替换为本次版本。

```powershell
git tag -a v1.0.1 origin/main -m "TVHub v1.0.1"
git push origin refs/tags/v1.0.1
```

推送 `v` 加数字开头的标签触发自动发布。版本须匹配 `package.json`，目标提交须已进入 `main`。所有平台重新构建并通过测试后，只有发布任务获得 `contents: write` 和 `packages: write`。发布任务会核对八个包及同名校验文件，拒绝多余文件、重名版本和版本草稿。已有的发布标签不能移到其他提交。

| 文件名后缀 | 内容 |
| --- | --- |
| `Windows-x64-Lite.zip` | 内置运行时和启动脚本的 Windows x64 便携版 |
| `Linux-x64-Lite.tar.gz`、`Linux-arm64-Lite.tar.gz` | 两种 Linux 便携版，运行 `./start.sh` |
| `macOS-x64-Lite.tar.gz`、`macOS-arm64-Lite.tar.gz` | Intel 和 Apple Silicon 便携版，运行 `./start.command` |
| `Windows-x64-Updater.zip` | 旧版首次安装升级工具，解压至 start.cmd 旁 |
| `Server.tar.gz` | 跨平台服务包，使用系统 Node.js、FFmpeg 和 FFprobe |
| `Source.zip` | 项目源码、资源、文档、测试和打包脚本 |

每个包的前缀是 `TVHub-v版本号-`，另附一份 `.sha256`，总计 16 个附件。应用和镜像均不含用户数据。使用步骤见[跨平台运行说明](platforms.md)。

### GHCR 与稳定版

- 仅发布已在原生机器测试过的镜像。核对仓库、提交、版本和架构标签后，推送两个架构的镜像，通过 [Docker Buildx](https://docs.docker.com/reference/cli/docker/buildx/imagetools/create/) 创建 `ghcr.io/yaoxin940211/tvhub:v版本号`。读取并校验镜像索引，确认含 `linux/amd64` 和 `linux/arm64`，随后创建 GitHub Release。
- 正式版版本号高于所有已发布稳定版时，将其设为最新稳定版，随后更新镜像的 `latest`。预发布（如 `v1.2.0-rc.1`）和回补旧版本均不改动 `latest`。预发布不触发 Windows 稳定版升级。自动发布不会连接或重启已部署的服务。
- 采用当前仓库的 `GITHUB_TOKEN`，不需要长期令牌。首次发布时检查 [GitHub Packages 的可见性和仓库授权](https://docs.github.com/en/packages/learn-github-packages/configuring-a-packages-access-control-and-visibility)。新建容器包默认可能是私有的。若要允许匿名拉取，由所有者确认后把该包设为 Public，再在未登录的环境测试拉取。参阅 [GHCR 使用说明](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)。
- 失败时先核对 Actions 日志、Releases 草稿和镜像索引。推送中断时可能已存在单架构标签。若正式 Release 已成功而 `latest` 更新失败，先核对它仍为最新稳定版及对应镜像的两个平台，再用 `docker buildx imagetools create --tag ghcr.io/yaoxin940211/tvhub:latest ghcr.io/yaoxin940211/tvhub:v版本号` 恢复，随后执行 `docker buildx imagetools inspect ghcr.io/yaoxin940211/tvhub:latest`。不要移动标签或覆盖已发布附件。

## 本地构建发布附件

### Linux 和 macOS

每台机器只打包本机系统和架构。使用官方 Node.js 22.16+ 二进制发行版（保留 `bin/` 上一级的 `LICENSE`）、curl、tar、make。Linux 还需 GCC、binutils、xz 和 musl-tools。macOS 使用 Xcode Command Line Tools 的 clang、otool 和 codesign，本地签名不含 Apple 公证。运行完整测试另需支持 libx264 的 FFmpeg 和 FFprobe。[Homebrew 的 FFmpeg 预编译包](https://formulae.brew.sh/formula/ffmpeg)只支持 Apple Silicon 版 macOS。Intel Mac 的 CI 从[固定版本的测试工具](https://github.com/eugeneware/ffmpeg-static/releases/tag/b6.1.1)下载并校验二进制，仅用于合成媒体测试，分发包独立从源码构建。

```sh
npm ci
npm run pack:unix
node scripts/smoke.mjs --portable
```

打包脚本从 [FFmpeg 发布站](https://ffmpeg.org/download.html) 获取 8.1.4 源码，先校验固定 SHA-256，再解压到临时目录，用 [build-ffmpeg.sh](../packaging/build-ffmpeg.sh) 构建仅处理本地输入的 FFmpeg 和 FFprobe。`TVHUB_FFMPEG_SOURCE` 可指定已下载的同版本 tar.xz，校验保持开启。`TVHUB_BUILD_JOBS` 默认 3。更新版本时先核对官方签名及源码哈希，再更新 [unix.mjs](../packaging/unix.mjs)。按 [FFmpeg 许可说明](https://ffmpeg.org/legal.html)随包保留许可、对应源码和编译参数。启动测试清空系统 PATH，用包内程序合并音视频，验证帧数、时长以及服务自检。

### Windows

在干净的 Windows x64 检出目录中使用 Node.js 22.16+，确保 `node.exe` 同目录有 `LICENSE`。打包优先使用 `%ProgramFiles%\7-Zip\7z.exe`，未安装时使用 PATH 中的 `tar.exe`。ZIP 需以 UTF-8 保存中文台标文件名。所有系统的服务包和 Unix 便携包统一通过锁文件中的 Node.js tar 库创建，避免 Windows Server 2025 的 tar.exe 压缩崩溃。Linux 和 macOS 源码打包优先使用 Python 3 标准库，缺少 Python 3 时使用系统 zip。

本地和 GitHub Actions 共用 [FFmpeg 安装脚本](../packaging/ffmpeg.mjs)。测试和便携版打包会检查项目 `runtime/` 下的两个 EXE，需要下载时使用 Windows 自带的 `curl.exe` 和 `tar.exe`。可提前运行 `npm run setup:ffmpeg`。升级 FFmpeg 时同时更新脚本中的版本、压缩包及两个 EXE 的 SHA-256。根目录的 `runtime/` 不进入 Git 或源码包。

```powershell
npm ci
npm run release
```

此命令只生成 Windows 两个 ZIP、通用服务包、源码包及其校验文件，保存到 `release/v版本号/`。Linux 和 macOS 便携包在对应系统分别构建。

单独构建可使用 `npm run pack:server`、`npm run pack:win` 或 `npm run pack:source`。新增顶层文件或目录后，检查 [source.mjs](../packaging/source.mjs) 的收录规则。相同版本重新打包会替换同名文件。

**不要公开 Full 包。** 私人迁移命令 `npm run pack:win -- --with-data` 还会生成 Full 包。虽然快照会清除账号、登录令牌、观看进度和服务器标识，但会保留来源和媒体地址。不要上传整个 `release/`、数据库、初始密码、下载目录或本地诊断文件。公开分发前请核对项目授权、第三方组件及素材的分发条件。

## 验证附件

在根目录运行以下命令，核对 Windows 构建的四个包与各自的 SHA-256 文件。若只下载了其中一个包，在下载目录中使用 `Get-FileHash -Algorithm SHA256 文件名`，与相应校验文件的第一列比较。

```powershell
$tag = 'v' + (Get-Content -Raw package.json | ConvertFrom-Json).version
foreach ($edition in 'Source.zip', 'Server.tar.gz', 'Windows-x64-Lite.zip', 'Windows-x64-Updater.zip') {
    $archive = "release/$tag/TVHub-$tag-$edition"
    $expected = (Get-Content -Raw "$archive.sha256" -ErrorAction Stop).Split(' ')[0]
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $archive -ErrorAction Stop).Hash
    if ($actual -ne $expected) { throw "校验失败 $archive" }
    Write-Output "校验通过 $archive"
}
```

打包后运行 `node scripts/smoke.mjs` 和 `node scripts/smoke.mjs --portable`，分别解压服务包和便携包到临时目录并离线启动两次。

解压到空目录试运行便携版，确认首页、`/vod`、`/admin` 和 `/api/status` 能访问。已有实例运行时可先设置 `$env:PORT = '3100'` 和 `$env:TVHUB_LOCAL_ONLY = '1'`，在同一终端执行解压目录内的 `.\start.cmd`。
