# 仓库与版本发布

[返回项目首页](../README.md) · [版本记录](../CHANGELOG.md)

Git 保存代码、锁文件、测试和文档。压缩包作为发布附件单独上传。以下命令在项目根目录的 PowerShell 中运行。

## 首次推送

在 GitHub、GitLab、Gitee 或其他平台创建空仓库，跳过自动创建 README、许可证和忽略文件。先核对当前分支、提交作者、标签与已有远程地址。

```powershell
git status -sb
git log -1 --format=fuller
git tag -n
git remote -v
```

如果还没有 `origin`，把下面的地址换成平台提供的 HTTPS 或 SSH 地址。使用已有的 `origin` 时跳过第一行。

```powershell
git remote add origin https://example.com/owner/TVHub.git
git push -u origin main
git push origin v1.0.0
```

如果远程已有提交，先获取并检查历史，再决定如何合并。请勿强制覆盖。推送标签后，在平台的发布页面选择已有标签，填写[版本记录](../CHANGELOG.md)中对应版本的内容，再上传附件。

## 构建发布附件

在干净的 Windows x64 检出目录中使用 Node.js 22.16+，确保 `node.exe` 同目录有 `LICENSE`，并且 `tar.exe`、可独立运行的 `ffmpeg.exe` 和 `ffprobe.exe` 都在 PATH 中。

```powershell
npm ci
npm run release
```

版本号取自 `package.json`。例如，v1.0.0 的附件位于 `release/v1.0.0/`，上传时只选下列四个文件。

| 文件 | 内容 |
| --- | --- |
| `TVHub-v1.0.0-Windows-x64-Lite.zip` | Windows 便携版，含运行时、前端、服务端、启动脚本和第三方声明 |
| `TVHub-v1.0.0-Windows-x64-Lite.zip.sha256` | 便携版校验值 |
| `TVHub-v1.0.0-Source.zip` | 项目源码、资源、文档、测试和打包脚本 |
| `TVHub-v1.0.0-Source.zip.sha256` | 源码包校验值 |

单独构建可使用 `npm run pack:win` 或 `npm run pack:source`。新增顶层文件或目录后，检查 [source.mjs](../packaging/source.mjs) 的收录规则。相同版本重新打包会替换同名文件。

**不要公开 Full 包。** 私人迁移命令 `npm run pack:win -- --with-data` 还会生成 Full 包。虽然快照会清除账号、登录令牌、观看进度和服务器标识，但会保留来源和媒体地址。不要上传整个 `release/`、数据库、初始密码、下载目录或本地诊断文件。公开分发前请核对项目授权、第三方组件及素材的分发条件。

## 验证附件

在根目录运行以下命令，核对两个 ZIP 与各自的 SHA-256 文件。若只下载了其中一个包，在下载目录中使用 `Get-FileHash -Algorithm SHA256 文件名`，与相应校验文件的第一列比较。

```powershell
$tag = 'v' + (Get-Content -Raw package.json | ConvertFrom-Json).version
foreach ($edition in 'Source', 'Windows-x64-Lite') {
    $zip = "release/$tag/TVHub-$tag-$edition.zip"
    $expected = (Get-Content -Raw "$zip.sha256" -ErrorAction Stop).Split(' ')[0]
    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $zip -ErrorAction Stop).Hash
    if ($actual -ne $expected) { throw "校验失败 $zip" }
    Write-Output "校验通过 $zip"
}
```

解压到空目录试运行便携版，确认首页、`/vod`、`/admin` 和 `/api/status` 能访问。已有实例运行时可先设置 `$env:PORT = '3100'` 和 `$env:TVHUB_LOCAL_ONLY = '1'`，在同一终端执行解压目录内的 `.\start.cmd`。

## 后续版本

以补丁版本为例，先提交功能改动，在干净的 `main` 分支上运行 `npm version patch --no-git-tag-version`，同步更新 `package.json` 和锁文件。在 `CHANGELOG.md` 中补充日期、改动和升级说明。完成构建与验证后，检查差异，再提交并创建附注标签。

```powershell
$tag = 'v' + (Get-Content -Raw package.json | ConvertFrom-Json).version
git add package.json package-lock.json CHANGELOG.md
git diff --cached
git commit -m "发布 TVHub $tag"
git tag -a $tag -m "TVHub $tag"
git push origin main
git push origin $tag
```

在平台上为新标签创建发布，上传刚验证过的对应版本附件。
