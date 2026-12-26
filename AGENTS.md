# TVHub 开发指南

TVHub 为家庭局域网提供直播和点播。默认用中文沟通，界面文案和测试名称沿用中文。Vue 3 和 Vite 构建前端，Express 提供页面、API 和媒体代理，SQLite 保存本地状态。

## 先隔离，再验证

1. 用 `git status --short` 和 `git diff` 了解当前工作，保留已有改动。若当前目录正在提供服务，用独立工作树开发。不要在运行中的目录安装依赖、构建或运行测试。换端口无法隔离数据库。
2. 使用 Node.js 22.16+。独立检出后运行 `npm ci`。Windows x64 运行 `npm run setup:ffmpeg`，其他平台在 PATH 中提供 FFmpeg 和 FFprobe。运行 `npm run doctor` 检查依赖、SQLite、媒体工具和端口。
3. **页面开发用 `npm run dev`**。在 `http://127.0.0.1:3100` 预览，端口冲突用 `TVHUB_DEV_PORT` 更换。每次在 `.dev/run-*` 创建新的离线片库、合成视频和账号，密码文件位置见终端。前端支持热更新，服务端改动需重新启动开发进程。用 Ctrl+C 停止。
4. `npm start` 和 `npm run serve` 使用当前目录的真实数据，默认访问外部订阅。不要复制真实的 `data/`、`downloads/`、自定义下载目录或凭据，避免操作系统域名映射、计划任务或重启其他实例。

## 选择最小验证范围

| 目的 | 命令 |
| --- | --- |
| 复现单个问题 | `npm exec -- tsx --test --test-name-pattern="卡顿" test/optimization.test.ts` |
| 按文件跑测试 | `npm exec -- tsx --test test/admin.test.ts test/local-host.test.ts` |
| 类型、ESLint、快速测试 | `npm run check`，也可单独运行 `typecheck`、`lint`、`test:fast` 脚本 |
| 页面与交互 | `npm run build`、`npm run test:ui`。首次先运行 `npx playwright install chromium` |
| 媒体、数据库、平台或依赖变更 | `npm test`，包含真实 FFmpeg 和平台相关测试 |

直接运行 `tsx` 跳过媒体工具准备步骤。构建写入 `dist/`。打包、浏览器和容器验证见 [测试指南](.agents/testing.md)，完整命令见 [package.json](package.json)。

## 从改动找到代码

入口是 [App.vue](src/App.vue)、[server.ts](src/server.ts) 和 [app.ts](src/app.ts)。沿调用链检查 `src/shared/` 的响应类型、权限与错误处理。按需阅读 [架构](.agents/architecture.md)、[数据库](.agents/database.md)、[播放和下载](.agents/playback.md)。

| 改动 | 入口（默认在 `src/`） | 优先跑 `test/` 下的用例 |
| --- | --- | --- |
| 直播 `/?view=0`、节目单 | `LivePlayer.vue`、`parse.ts`、`iptv.ts` | `live.test.ts`、`clients.test.ts` |
| 点播 `/`、`/vod` 与采集 | `Vod.vue`、`vod-api.ts`、`vod.ts` | `vod.test.ts`、`vod-sync.test.ts` |
| 片库查询与索引 | `catalog.ts`、`catalog-query.ts`、`search-index.ts` | `search.test.ts` |
| 代理、预读与缓存 | `media.ts`、`vod-buffer.ts`、`video-cache.ts` | `live.test.ts`、`vod-buffer.test.ts`、`video-cache.test.ts` |
| 选线、卡顿与限速 | `playback-client.ts`、`playback-api.ts`、`bandwidth.ts` | `optimization.test.ts` |
| 下载 `/vod?downloads=1` | `Downloads.vue`、`downloads.ts`、`download-media.ts` | `download.test.ts`、`queue.test.ts` |
| 下载到手机 | `PhoneDownload.vue`、`phone-downloads.ts`、`download-catalog.ts` | `phone.test.ts`、`ui/tvhub.spec.ts` |
| 后台 `/admin`、账号与 Emby | `auth.ts`、`local-host.ts`、`viewers.ts`、`emby.ts` | `admin.test.ts`、`local-host.test.ts`、`clients.test.ts` |
| 免安装包与镜像 | `packaging/unix.mjs`、`packaging/release.mjs`、`scripts/distribute.mjs`、`Dockerfile` | `release.test.mjs`、`archive.test.mjs`，再按测试指南验证实包 |
| Windows 启动与升级 | 根目录 `.cmd`、`packaging/`、`src/updates.ts` | `restart.test.mjs`、`updates.test.ts`、`portable-update.test.ts` |

## 保持这些边界

- **数据库**　导入模块不应创建文件。服务显式调用 `openLibrary`。单元测试用 `openDatabase(':memory:', { defaults: false })` 或临时目录。修改表结构时验证旧库升级、重复初始化以及已删除的订阅。
- **权限**　分别判断局域网观看、管理员会话和本机操作。受保护的管理接口放在 `installAuth` 之后。`/api/downloads` 仅限本机。`/api/phone-downloads` 只接受已启用片库的影片和分集，禁止暴露路径、队列或上游地址。写请求保留来源和 `X-TVHub` 检查，覆盖允许和拒绝两条路径。
- **媒体**　外部请求走 `network.ts` 的 `checkUrl` 和 `openRemote` 或 `remotePool`，重定向也要验证。合并只给 FFmpeg 本地数据。验证一个客户端退出不影响其他人。
- **片库**　保留 `readCatalog` 的同步和工作线程两条路径。源码由 `catalog-worker.cjs` 加载 TypeScript，分发包由 [bundle.mjs](packaging/bundle.mjs) 单独打包工作线程。

## 收尾

- 修复缺陷先补 `node:test` 回归用例。沿用严格 TypeScript、Vue `<script setup lang="ts">` 和服务端相对导入的 `.ts` 后缀。按需格式化改动文件，避免无关的全仓重排。
- 同步用户可见变化至 [README](README.md) 或 [使用指南](docs/guide.md)。新增分发文件检查 [源码包清单](packaging/source.mjs)。平台验证见 [运行说明](docs/platforms.md)，改造记录见 [spec](docs/spec.md)。
- 检查 `git status --short`、`git diff`、`git diff --check` 和新增文件。保留 `.gitattributes` 约定，不提交生成物、真实订阅、密码或令牌。说明实际检查和未验证项。合入 `main` 走 PR，推送版本标签会触发[发布](docs/releasing.md)。
