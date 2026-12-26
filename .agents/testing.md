# 选择验证范围

| 场景 | 在独立工作树根目录运行 |
| --- | --- |
| 环境与依赖 | `npm ci`，然后 `npm run doctor` |
| 精确复现 | `npm exec -- tsx --test --test-name-pattern="卡顿" test/optimization.test.ts` |
| 常规改动 | `npm run check` 检查类型、ESLint 和快速测试 |
| 页面与路由 | `npm run build` 和 `npm run test:ui` |
| 媒体或跨模块 | `npm test`，包含真实 FFmpeg 和各平台适用的集成测试 |
| 独立服务包 | `npm run pack:server` 后运行 `node scripts/smoke.mjs` |
| Windows 便携版 | `npm run pack:win` 后运行 `node scripts/smoke.mjs --portable` |
| Linux 和 macOS 免安装包 | `npm run pack:unix`，再运行 `node scripts/smoke.mjs --portable`。编译器要求见[发布指南](../docs/releasing.md) |
| 附件与镜像发布 | `npm exec -- tsx --test test/release.test.mjs`，PR 还会在临时镜像仓库验证两种架构 |
| Docker | `docker build -t tvhub:test .` 后运行 `node scripts/docker-smoke.mjs tvhub:test` |

首次浏览器测试先运行 `npx playwright install chromium`。缺少 Linux 系统库的 CI 使用 `npx playwright install --with-deps chromium`。浏览器测试独立启动子进程，等待 IPC 返回随机端口，结束后清理自己的目录。不要复用正在运行的服务器。测试截图仅在失败时保存在 test-results。

触屏下载用例会实际保存文件、核对中文名，并在禁用网络的新浏览器中检查播放和拖动。补充 WebKit 验证时先运行 `npx playwright install webkit`，再运行 `npx playwright test --browser=webkit --grep 触屏下载`。

快速测试自动发现顶层 `test/*.test.ts` 和 `test/*.test.mjs`。依赖系统工具的集成测试在 [test-fast.mjs](../scripts/test-fast.mjs) 中排除，仍由 npm test 运行。新建测试用 node:test 和 node:assert/strict。优先复用 `test/helpers/` 的临时目录、离线媒体和片库数据。

修改 `test/fixtures/` 或增加新顶层文件时检查源码打包清单。只对改动文件执行 `npm exec -- prettier --write 文件路径`。全仓格式化会产生额外差异。
