# 从入口追踪一条请求

- 页面入口为 `src/main.ts` 和 `src/App.vue`。路径和查询参数决定显示点播、直播、下载或管理页。修改入口时保留刷新、深链接、独立标签页以及返回列表的筛选条件。
- `src/server.ts` 负责正式监听和定时任务。`src/app.ts` 的 `createService` 注册中间件与路由，开发模式复用相同 API，在最后挂 Vite。不要从测试导入 `server.ts`。一个服务进程只运行一套片库和调度器。
- `src/shared/` 放浏览器与 Node 共用的传输类型。只用类型导入。修改响应时同时检查服务端的返回值、客户端消费点和 API 测试。HTTP 输入和 SQLite 返回行仍需运行时检查。
- 搜索路径为 `use-vod-library.ts` → `vod-api.ts` → `catalog.ts` → `catalog-query.ts`。播放、维护和读查询分开调度。变更字段时兼顾 Web 列表和 Emby 的分页、排序与筛选。
- `local-host.ts` 按实际连接判断本机与局域网。保护管理接口时在 `installAuth` 后注册。下载管理只接受本机，写请求保留来源与 `X-TVHub` 校验。容器发布的地址只能赋予局域网权限。
- 正式前端由 `assets.ts` 从 dist 提供。Windows 便携版及跨平台包共用 `packaging/bundle.mjs`，主服务与片库线程分开打包。仅 Windows 便携版启用一键升级。
