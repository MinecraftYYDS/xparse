# XParse

XParse 是一个可自托管的 X / Twitter 帖子解析工具。粘贴公开帖子的链接，就能查看正文、预览媒体，以及下载图片、视频和 GIF。无需登录，也不需要付费 X API。

## 功能

- 支持 `x.com` 和 `twitter.com` 链接，提取正文、多张图片、视频和动图。
- X 动图以 MP4 预览，通过 FFmpeg 转换为真正的 `.gif` 下载；普通视频保留 MP4，支持断点续传。
- 显示解析、下载和 GIF 转换进度。界面适配手机和桌面，默认亮色，可切换暗色。
- 回复帖支持单独解析直接被回复的帖子，或按时间顺序展开当前回复所在的链；链中媒体按需加载。
- 可通过 `/autoparse?url=用户名/status/帖子ID` 打开即解析，或在首页把「点我𝕏解析」拖到桌面浏览器书签栏。
- `/stats` 是公开只读统计页，展示缓存容量与解析次数。
- 为单个媒体生成至少 24 小时有效的分享链接。默认缓存上限为 50 GB，最长保留 14 天；容量清理不会提前作废已签发的链接。

## 本地运行

需要 **Node.js 24** 和 **FFmpeg**，并确保 `ffmpeg` 在 `PATH` 中。

```sh
git clone https://github.com/MinecraftYYDS/xparse.git
cd xparse
npm ci
npm start
```

打开 [http://127.0.0.1:8080](http://127.0.0.1:8080)，粘贴公开帖子链接并点击「解析帖子」。SQLite 和媒体文件默认保存在 `./data`。

## 自托管

在 Linux 上可使用 Docker Compose：

```sh
cp .env.example .env
# 编辑 .env：设置端口、站点地址，并替换或移除示例代理。
docker compose up -d --build
```

| 配置项 | 用途 |
| --- | --- |
| `HOST` / `PORT` | 监听地址和端口。使用同机反向代理时建议保留 `127.0.0.1`。 |
| `PUBLIC_ORIGIN` | 公网 HTTPS 地址，用于生成分享链接，如 `https://xparse.example.com`。 |
| `MEDIA_PROXY_URL` | 可选 HTTP 代理。服务器能直连 `pbs.twimg.com` 和 `video.twimg.com` 时可以不设置。 |
| `FX_LOCAL_URL` / `FX_LOCAL_HOST` | 可选的自托管 FxEmbed 地址和 Host 请求头。按[上游文档](https://github.com/FxEmbed/FxEmbed#docker)部署，验证解析成功后再启用。 |
| `TRUST_PROXY` | 仅当应用只接受受信反向代理的流量、且代理会覆盖 `X-Real-IP` 时设置为 `1`。 |

公网部署建议用 HTTPS 反向代理。如果入口与应用不在同一台机器，可选用 frp STCP；[deploy/](deploy/) 里的 Nginx 和 frp 文件是部署参考，使用前请替换域名、端口和路径，不要原样执行。请为缓存留出足够磁盘空间，升级或回滚时保留数据卷，不要提交 `.env` 或部署密钥。

## 开发与反馈

```sh
npm run check
npm test
# 启动应用后，使用公开帖子检查真实上游和媒体下载：
python deploy/smoke.py http://127.0.0.1:8080
```

欢迎提交 [Issue](https://github.com/MinecraftYYDS/xparse/issues) 或 Pull Request。报告解析失败时，请提供可公开访问的示例帖子和错误提示，不要附带 Cookie、密钥或私有日志。

## 限制

仅支持可访问的公开帖子。免费上游可能限流、故障或变更；GIF 超出转换限制时可下载原 MP4。请只下载和分享你有权使用的内容。本项目与 X / Twitter 无关联。
