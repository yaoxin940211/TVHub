# 仓库与版本发布

[返回项目首页](../README.md) · [版本记录](../CHANGELOG.md)

Git 保存代码、锁文件、测试和文档。压缩包作为发布附件单独上传。以下命令在项目根目录的 PowerShell 中运行。

## 通过 PR 更新版本

所有改动通过 PR 合入 `main`。CI 先运行类型检查、ESLint 和快速测试，再分别验证 Windows、Linux 和 macOS 包。Linux 也运行 Playwright 和 Docker 测试。新建或更新 PR 时，GitHub Actions 的 `TVHub Windows CI` 会在 Windows x64 上安装依赖、运行测试、检查类型、构建并试打包。该检查通过后，仓库所有者才可合并。PR 不会发布附件。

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

推送 `v` 加数字开头的标签会触发 GitHub Actions。标签须等于 `v` 加 `package.json` 中的版本号，提交须已进入 `main`。工作流重新运行测试和打包，校验三个 ZIP 和一个服务包的 SHA-256，再创建 GitHub Release，自动生成发布说明并上传下列八个附件。带预发布后缀的版本（例如 `v1.1.0-rc.1`）会标为预发布。

在仓库的 Actions 页面查看运行结果，在 Releases 页面核对附件。失败时先检查日志和是否已生成草稿。修复代码请走新的 PR，已发布的标签不要移动或覆盖。

## 本地构建发布附件

在干净的 Windows x64 检出目录中使用 Node.js 22.16+，确保 `node.exe` 同目录有 `LICENSE`。打包优先使用 `%ProgramFiles%\7-Zip\7z.exe`，未安装时使用 PATH 中的 `tar.exe`。ZIP 需以 UTF-8 保存中文台标文件名。Linux 和 macOS 源码打包优先使用 Python 3 标准库，缺少 Python 3 时使用系统 zip。

本地和 GitHub Actions 共用 [FFmpeg 安装脚本](../packaging/ffmpeg.mjs)。测试和便携版打包会检查项目 `runtime/` 下的两个 EXE，需要下载时使用 Windows 自带的 `curl.exe` 和 `tar.exe`。可提前运行 `npm run setup:ffmpeg`。升级 FFmpeg 时同时更新脚本中的版本、压缩包及两个 EXE 的 SHA-256。根目录的 `runtime/` 不进入 Git 或源码包。

```powershell
npm ci
npm run release
```

版本号取自 `package.json`。例如，v1.1.0 的附件位于 `release/v1.1.0/`，上传时只选下列八个文件。

| 文件 | 内容 |
| --- | --- |
| `TVHub-v1.1.0-Windows-x64-Lite.zip` | Windows 便携版，含运行时、前端、服务端、启动脚本和第三方声明 |
| `TVHub-v1.1.0-Windows-x64-Lite.zip.sha256` | 便携版校验值 |
| `TVHub-v1.1.0-Windows-x64-Updater.zip` | 旧版用户首次安装升级工具用，直接解压至 start.cmd 旁 |
| `TVHub-v1.1.0-Windows-x64-Updater.zip.sha256` | 升级工具校验值 |
| `TVHub-v1.1.0-Server.tar.gz` | 跨平台服务包，含前端、服务和片库工作线程，使用系统 Node.js、FFmpeg 和 FFprobe |
| `TVHub-v1.1.0-Server.tar.gz.sha256` | 服务包校验值 |
| `TVHub-v1.1.0-Source.zip` | 项目源码、资源、文档、测试和打包脚本 |
| `TVHub-v1.1.0-Source.zip.sha256` | 源码包校验值 |

单独构建可使用 `npm run pack:server`、`npm run pack:win` 或 `npm run pack:source`。新增顶层文件或目录后，检查 [source.mjs](../packaging/source.mjs) 的收录规则。相同版本重新打包会替换同名文件。

**不要公开 Full 包。** 私人迁移命令 `npm run pack:win -- --with-data` 还会生成 Full 包。虽然快照会清除账号、登录令牌、观看进度和服务器标识，但会保留来源和媒体地址。不要上传整个 `release/`、数据库、初始密码、下载目录或本地诊断文件。公开分发前请核对项目授权、第三方组件及素材的分发条件。

## 验证附件

在根目录运行以下命令，核对三个 ZIP 和一个服务包与各自的 SHA-256 文件。若只下载了其中一个包，在下载目录中使用 `Get-FileHash -Algorithm SHA256 文件名`，与相应校验文件的第一列比较。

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
