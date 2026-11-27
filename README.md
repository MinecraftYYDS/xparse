# XParse

公开 X/Twitter 帖子的正文、图片、视频和 GIF 解析站。动图用 MP4 预览，用 FFmpeg 生成可下载、可分享的真实 GIF。

## 开发

需要 Node.js 24 和 FFmpeg。运行 `npm ci`、`npm run check`、`npm test`，然后 `npm start`，访问 `http://127.0.0.1:8080`。默认将 SQLite 索引和媒体写入 `./data`。本机 CI 和发布 CI 不依赖公开接口；真实接口另用 `python deploy/smoke.py URL` 检查。

## 部署

- 应用 VPS：把 `.env.example` 复制为 `.env` 并校对端口；运行 `docker compose up -d --build`。Compose 使用 host 网络访问已有 Mihomo `127.0.0.1:7890`，应用只监听本机。代理只用于两个已校验的 X 媒体域名，不转发任意请求。
- FxEmbed：可按 [上游 Docker 文档](https://github.com/FxEmbed/FxEmbed#docker)另行部署，固定提交。在上游 Compose 中将端口映射改成 `127.0.0.1:18787:8787`，并用 Host `api.fxtwitter.com` 验证 `/2/status/20` 及四种样例；验证通过才设置 `FX_LOCAL_URL`。首版不使用个人登录凭据。
- frp：应用机以 `app` 模式，公网机以 `edge` 模式运行 `deploy/install-frpc.sh`。脚本从 stdin 读取双方共用的 64 位十六进制 STCP 密钥；认证沿用各机器现有的 frp 配置，独立 systemd 服务不重启已有隧道。两机模板路径和端口见脚本。
- 公网机：将 DNS 的 `xparse.awacat.cc` CNAME 指向 `fwq.awacat.cc`（DNS-only）。添加 `deploy/nginx-http.conf`，创建 `/var/www/xparse-acme`，用 Certbot webroot 签发证书后再启用 `deploy/nginx.conf`；每次先 `nginx -t` 再 reload。给证书续期配置 Nginx reload 部署钩子。
- 回滚：禁用 XParse 的 Nginx 站点及两边的 `frpc-xparse` 服务即可撤下入口，不影响其他服务。应用回滚用上一版本镜像；保留 Compose 的 `data` 卷，不要用 `down -v`。

## 限制

只支持可访问的公开帖子。免费上游接口可能限流或变更。文件和临时空间共用 50 GB 上限；从写入起最多保存 14 天。链接签发后 24 小时内不会因容量淘汰失效；容量不足时暂停新任务。视频断点续传使用单字节区间。超出转换限制的动图可下载原 MP4。
