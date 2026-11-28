# Inspiration Link Studio

一个本地部署的链接解析与媒体提取工作台。后端会优先使用平台专用逻辑和 `yt-dlp` 提取可用资源，失败时返回明确原因。

## 启动

```bash
node server.js
```

打开浏览器访问：

```text
http://localhost:3000
```

## 当前能力

- 支持粘贴链接并识别常见平台来源。
- 支持整段分享文案，会自动抽取里面的第一个 `http/https` 链接。
- 支持 B 站公开视频的专用提取，返回视频轨、音频轨和封面。
- 支持 YouTube、TikTok、抖音等 `yt-dlp` 支持的平台，并启用 Node EJS 挑战解析。
- 支持直接媒体文件链接，例如 `.mp4`、`.webm`、`.jpg`、`.png`、`.m4a`。
- 后端解析入口集中在 `server.js` 的 `/api/parse`，资源代理入口为 `/api/download`。

## 说明

部分平台会要求 Cookie、登录态、地区网络或更严格的请求条件。若链接提示需要 Cookie，可在项目根目录放置 `.cookies.txt` 或设置 `YTDLP_COOKIES=/path/to/cookies.txt` 后重试。Cookie 文件不会被提交到 Git。

## 检查

```bash
npm run audit
npm test
```

## 线上部署

推荐把前端继续放在 Netlify，把后端 `server.js` 部署到 Render、Railway 或 VPS。

Render Web Service 可使用：

```text
Build Command: timeout --kill-after=5s 45s npm run build
Start Command: node server.js
Health Check Path: /api/health
```

构建用 Python 3.11+ 和 pip 22.3+ 将固定版本的提取器装进 `.media-venv`。Render 复用构建缓存里的 wheel，同一依赖版本可离线安装。构建阶段执行 yt-dlp、FFmpeg 及回归测试。新进程监听端口前只检查打包的 Python 模块和 FFmpeg，避免冷启动时加载整套提取器。收到停机信号后，旧进程最多等待 25 秒让已接收的 HTTP 请求结束。

从触发发布开始计时，确认公网 `/api/health` 返回目标 `revision` 及 `ffmpeg: "ready"`，再走一次提取和媒体字节读取。目标是 120 秒内可用。新部署未通过就绪检查时，Render 保持上一版接流。调试部署故障时，先看构建日志，再核对服务设置中的 Build Command 和 Health Check Path。

环境变量：

```text
HOST=0.0.0.0
CORS_ORIGIN=*
EXTRACTOR_TIMEOUT_MS=20000
DOWNLOAD_TIMEOUT_MS=30000
PARSE_CACHE_TTL_MS=90000
```

后端上线后，在前端 `app.js` 之前设置：

```html
<script>
  window.MUSEMATRIX_API_BASE = "https://你的后端域名";
</script>
```

## 本地记录与媒体有效期

浏览器仅保留最近 6 张卡片；重要笔记请导出 Markdown。存储不可用时，页面仍能工作，但会明确提示记录仅在本次页面有效。重新打开超过 90 秒的历史卡片会重新提取媒体；“重新提取”按钮会绕过解析缓存。保存按钮的短时防重复机制只代表请求已发出，不能确认浏览器下载已完成。

## 网关与发布

`netlify/functions/` 和 `tests/functions.test.mjs` 是 Netlify 网关的版本化源码。部署副本在 `../../musematrix-netlify/`：同步 `public/{index.html,app.js,styles.css}` 到其 `musematrix/`，同步 functions 与 tests，并保留副本自身的路径配置。不要同步 ZIP、虚拟环境或用户的 Sites 项目。

Netlify `/api/download` 只返回 302 到 Render；大媒体不经过 Function 响应体。Render 使用带背压的流式管道，保留 Range、If-Range、ETag 和 416 语义；默认大小上限为 2 GiB。公网验收需检查实际 302 → 206、Content-Range、字节数和 MP4 文件头，不能只检查健康接口。

普通网页仅由带 DNS 校验的元数据读取器处理，不交给 yt-dlp 的通用提取器。已识别平台仍依赖平台专用提取器及外部服务，其登录、地区和限流约束无法由本项目消除。内存解析缓存最多 100 条，同时执行的不同解析请求最多 4 个；相同链接复用在途请求。

## 2026-10-18 平台提取修复

B 站分享短链接会先展开再调用专用解析；多 P 链接保留页码。解析优先返回含声音的完整 HTML5 MP4，同时保留明确标注的高清仅视频轨、音频轨。第三方备用提取适用于已识别平台，保留实际平台名、资源头和清晰度；不把封面或播放清单当成可保存的 MP4。

第三方服务仍有独立限流，不能作为全部平台的唯一提取器。平台验收须使用真实链接并读取媒体字节，最终以可保存、可播放文件为准。

音画分离的 MP4/M4A 会额外生成“完整视频 MP4（含声音）”保存项。`/api/download?url=...&audio=...` 经相同公网 DNS/重定向校验取回两轨，再用 FFmpeg 仅合并封装；不会把远程地址直接交给 FFmpeg。最多同时合并两个任务，每个任务源文件总量不超过 256 MiB，成品缓存 5 分钟，最多保留 3 个已完成任务。普通完整 MP4 继续走原有流式下载。本地合并需要系统 FFmpeg 或已安装 `imageio-ffmpeg` 的 Python 环境。

合并下载可先追加 `prepare=1` 启动准备，再用 `prepare=status` 查询 `preparing/ready/failed` 和阶段文字。查询不存在或已经过期的任务时，会提示重新开始。准备完成后以原 URL 保存文件，避免一个长连接一直等待合并。音画两轨共用 95 秒读取时限，按 4 MiB 的 HTTP Range 分段读取，检查范围、长度和资源版本，并验证公网 DNS 和重定向目标。

一次未命中缓存的解析最多等待 36 秒，其中平台专用提取阶段最多 14 秒。B 站并发读取完整视频和分轨，两路结果分别处理。需要备用提取时，主提取器先启动，完整视频到达后只短暂等待可能更丰富的结果。服务会取消已不需要的提取工作。
