# 在 Windows、Linux、macOS 和 Docker 运行 TVHub

[返回首页](../README.md) · [使用指南](guide.md) · [开发指南](../AGENTS.md)

只在可信网络运行。首次正常启动会采集默认订阅。下列示例使用新目录与独立端口，避免和本机另一个实例共用数据。默认 HTTP 无加密，不向公网开放。以下命令不会代替旧实例或迁移家庭数据。

## Linux 和 macOS

安装 Node.js 22.16 或更高版本。Debian / Ubuntu 可用 `sudo apt-get install ffmpeg`，macOS 可用 `brew install ffmpeg`。确认 `node -v`、`ffmpeg -version` 和 `ffprobe -version` 可用。使用有写权限的普通用户目录。

### 使用跨平台服务包

解压 `TVHub-v版本号-Server.tar.gz` 到空目录，进入其中的 TVHub 目录，执行以下命令。此包包含前端和已打包的服务端及片库工作线程，运行时无需 npm。Node、FFmpeg 与 FFprobe 由系统提供。

```sh
cd TVHub
TVHUB_LOCAL_ONLY=1 PORT=3100 node runtime/server.cjs
```

### 从源码运行

在独立源码目录执行以下命令。Windows 便携版的启动、更新与重启方法见 [README](../README.md)。

```sh
npm ci
npm run doctor
TVHUB_LOCAL_ONLY=1 PORT=3100 npm start
```

打开 [首页](http://127.0.0.1:3100/) 或 [管理后台](http://127.0.0.1:3100/admin)。登录名为 admin，初始密码只在本机的 `data/initial-admin.txt` 中查看。按 Ctrl+C 停止。在相同目录再次启动会沿用原有数据。已有前端构建时可用 `npm run serve`。需要局域网共享时移除 `TVHUB_LOCAL_ONLY` 并限制防火墙访问范围。

- 独立测试时可加 `TVHUB_OFFLINE=1`，禁用远程媒体请求、启动采集和更新检查。真实服务部署时应移除此设置。演示数据专供 `npm run dev`。
- 下载附加目录使用 `TVHUB_DOWNLOAD_DIRS`。Linux 和 macOS 用冒号分隔，Windows 用分号。Linux 主机通过浏览器访问自身回环地址才能管理下载。远程管理时可使用受信任的 SSH 本地端口转发连接服务主机的回环地址。
- 通过系统服务启动时必须设置工作目录为 TVHub 所在目录，使用绝对的 Node 路径，并将 FFmpeg 和 FFprobe 所在目录加入服务进程的 PATH。自动安装升级只适用于 Windows 便携版。

## Docker Compose

在独立源码目录运行。默认将容器端口发布到主机的 127.0.0.1:3100。端口已使用时可设置 `TVHUB_PORT`。新项目应使用独立的 Compose 项目名以避免复用旧卷。

```sh
docker compose -p tvhub-home up -d --build
docker compose -p tvhub-home ps
docker compose -p tvhub-home exec tvhub cat data/initial-admin.txt
docker compose -p tvhub-home down
```

第三条命令仅供本人在可信终端查看密码。不要把输出发到聊天或日志。最后一条是停止和移除容器的命令，保留命名卷。不要用 `down -v` 清理需要保留的数据。

- 用 `TVHUB_BIND_IP` 选择主机已有的私有 IPv4 地址供局域网访问，例 `192.168.1.20`。不要填 0.0.0.0。此值同时传入容器的 `TVHUB_PUBLIC_HOST`，只允许匹配的地址和受支持的来源。主机和容器使用同一个端口。查阅客户端配置时选用该地址。
- Docker 默认网桥下，即使主机浏览器访问 127.0.0.1，容器收到的连接仍可能经网关转发。TVHub 只给它局域网权限。管理后台可凭密码访问，下载管理和本机专属操作保持受限。需要完整本机权限时建议使用原生服务包。
- 容器使用非 root 用户。两个命名卷分别挂在 `/opt/tvhub/data` 与 `/opt/tvhub/downloads`。更换为绑定目录时确认容器用户有权限。不要挂载运行中实例的数据。重建时保留卷和路径，先备份再升级。
- 镜像构建需要获取基础镜像、npm 依赖与系统 FFmpeg。使用 `TVHUB_OFFLINE=1` 可以关闭容器运行时外部采集，构建阶段仍需要网络或本地缓存。

## 验收

在另一终端访问 `http://127.0.0.1:3100/api/status`，应返回 `service` 为 TVHub。检查首页、直播页和后台。出现端口冲突先换新端口，切勿为了测试关闭现有服务。
