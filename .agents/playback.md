# 播放、缓存和下载

- 直播由 `LivePlayer.vue` 选线，点播由 `VodPlayer.vue` 协调。两者与本地回放共享 `PlayerScreen.vue`。改手势时覆盖鼠标、键盘、手机横屏和退出全屏。
- `playback-client.ts` 上报事件，`playback-api.ts` 确认媒体归属，`runtime.ts` 跟踪会话并通知限速器。多设备卡顿时，最后一个卡顿会话恢复或退出才解除自动限制，仍遵守手动限速。
- `playback/use-next.ts` 管理下一集选线与预读。跳转、换线和卸载要取消旧请求，过期的异步结果不得覆盖新播放。进度存储见 `playback/progress.ts`，尤其检查暂停页退出不能覆盖另一台设备的新进度。
- `network.ts` 中的 `openRemote` 用于订阅、采集和海报，`openMedia` 和 `remotePool` 用于播放、检测和下载。`outbound-ports.ts` 分配源端口，`media-retry.ts` 仅在收到可用响应前换出口，保留 Range、取消信号和每次跳转的地址校验。离线模式只使用显式注入的测试响应。不可放宽地址校验来适配测试。
- `media.ts` 转发 HLS 和 MP4，`video-cache.ts` 管理缓存，`download-blocks.ts` 只提供下载中已完成的块。验证 Range、拖动、跨设备取消、损坏文件、清除缓存和重新启动。
- 网页点播的 AES-128 分片由 `vod-buffer.ts` 整段交给 hls.js。Infuse 的连续 TS 流由 `ts-reader.ts` 生成，与电脑下载共用 `download-hls.ts` 和 `hls-key.ts`。测试覆盖密钥轮换、恢复明文和按字节跳读。手机下载中心新建合并任务仍只解析明文清单。
- 下载状态由 `downloads.ts` 驱动，`use-download-queue.ts` 管理前端轮询与操作。保留旧队列读取、断点续传及目录边界。
- 手机保存在 `PhoneDownload.vue` 和 `phone-downloads.ts`。在启用的片库中解析分集，优先复用电脑已下载的同一成片，否则在后台准备 MP4 或合并未加密点播 HLS。清单与独立音轨解析见 `download-hls.ts`，MP4 限速流式传输见 `phone-stream.ts`。只签发绑定连接来源的临时凭据。设备只能取消自己的准备请求，最后一个请求释放后才能停止共享合并。临时目录与下载队列分开。测试覆盖过期、取消、权限及脱网播放。
