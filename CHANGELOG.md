# OneNVR 版本记录

> wangluonvr 1.0.0–1.0.7 的历史记录见 `../wangluonvr/CHANGELOG.md`（本应用的内核即由它合并而来）。

## 2.1.31 — 兜底时长估算少对一次单位（恒 10 秒）→ 今天窗口的在线率被低估

**现场（2026-12-24，数据准确性核查）**：`range=today` 的在线率总比实际低一点（满勤通道 99.2%~99.6%），
断流清单里每条通道还稳定挂着一条「仍在断流」的 2~5 分钟短缝 —— 用合成 `recordings` 跑了一组敏感性
实验（段间缝隙 / 索引滞后 / 兜底估算各占多少），定位到其中一块是代码 bug。

**根因**：`src/scheduler.js` 的 `estimateDur()` 单位写错。

| | 公式 | 结果 |
|---|---|---|
| 旧 | `Math.max(10, Math.round(sizeBytes / (FALLBACK_BPS / 8) / 1000))` | `sizeBytes ÷ 262144` 已经是**秒**，再 `/1000` 变千秒 → 除 2.6 GB 以上的巨型文件外恒为下限 **10 秒** |
| 新 | `Math.max(10, Math.round(sizeBytes / (FALLBACK_BPS / 8)))` | 2 Mbps = 262144 B/s，30 MB → 120 秒 |

走到这里的只有 `realDur()` 返回 null 的段 —— fmp4 **还没落 moov 的正在写入段**。于是每轮扫描都把
「正在录的那一段」记成 10 秒，`end_ts` 偏短 4~5 分钟（下一轮 size 变了才校正），
连带影响在线时长、最长断流，以及 `isIdlePreRoll()` 拿这个假 `end` 判「空白预录段」。

**影响面**：事件时段（pre-roll）通道有 `SEG_WRITING_MS = 120s` 封口等待，走不到这里；
`api/playback.js` 的 `fallbackBps` 估算本来就是对的，没动。

| 层 | 改动 |
|---|---|
| `src/scheduler.js` | `estimateDur()` 去掉多出来的 `/1000`；注释写清 2 Mbps = 262144 B/s 的换算与踩坑原因；随 `module.exports` 导出，供单测直接断言 |
| `test/selftest.js` | 新增「兜底时长估算按 2Mbps 换算」：30MB → 120 秒、5MB → 20 秒、不足 10 秒兜底、不能恒等于下限 |

**自检 52 → 53**：全绿（53 pass / 0 fail）。

**顺带核出来的口径（不用改代码，写在这里免得下次又当 bug 查）**：
- 满勤通道今天显示 99.2%~99.6%、昨天约 99.7%，是取数节奏的固有损失 —— 段间缝隙（1s/5min 段 ≈ −0.33%）
  + `INDEX_MS` 5 分钟滞后（today 窗口 ≈ −0.42%）；当「有没有掉录像」的判断题完全够用。
- 断流清单总有一条「仍在断流」是索引滞后造成的，把「断流清单最小间隔」（`outageFloorMin`）调到 6~8 分钟即可消噪；
  断流**告警**阈值默认 30 分钟，不受影响。
- `range=30d` 的可信度 = 保留天数：`retention_days=30` 时最早几天已被回收成 `deleted=1`，30 天在线率会明显偏低。
- 归档（`local_deleted=1`）不参与 `deleted=0` 过滤，归档后仍计入在线 —— 「统计说在线」≠「本机能回看」。

## 2.1.30 — 日报时间改完不生效（点页头「保存」被静默丢弃）+ 失败重试不再刷日志

**现场（2026-12-23）**：13叔设了日报 08:25，实际还是 08:00 发。查下来**调度没问题**
（`isDailyDue` 到点才推），是 `monitor.cfg.daily.time` 一直是 `08:00` —— 8:25 那次修改压根没落到库里。
日志里最后一次「监控配置已更新」停在 12-18 14:35，之后没有任何 monitor-config 保存记录。

**根因**：2.1.21 把日报卡搬到「配置 · 录像巡检」时，页头「保存」的 patch 里去掉了 `daily`
（当时的理由是不传 = validate 保留现值）。于是页面有两个保存按钮：改完时间点页头「保存」→
toast「巡检配置已保存」→ daily 被**静默丢弃** → 下次进页面时间回弹 08:00。

| 层 | 改动 |
|---|---|
| `public/monitor.js` | 巡检页「保存」的 patch 补回 `daily: readDaily()`（时间为空则提示、不发请求）；toast 改「巡检与日报配置已保存」；卡片 hint 写清重试节奏 |
| `src/sys/monitor.js` | 失败重试分两类：**通道失败**（网络 / 平台限流）下一轮约 20 秒重试、连续失败 2 次后拉长到 10 分钟；**配置原因**（skipped：推送总开关关着 / 没有启用通道）静默 5 分钟重试一次，同一原因一天只记一条日志 |
| `src/sys/monitor.js` | 失败日志文案修正：「明天同一时间会再试」→ 实际是下一轮 / 10 分钟后（原本文案是错的），并带出首个通道的错误原文 |
| `src/sys/monitor.js` | `monitor.state` 新增 `dailyRetryAt` / `dailyFailN` / `dailySkipKey`；`isDailyDue` 认 `dailyRetryAt`；`toPublic().state` 一并暴露，排障看得见 |

**为什么之前一天刷 800 条日志**：12-17 那天日报推送被 skipped=disabled，`lastDailyDate` 永不更新，
tick 每 20 秒一轮就重试一次 → 18:32 到 22:58 刷了 800 条 WARN，文案还写着「明天同一时间会再试」。

**自检 51 → 52**：新增「日报失败退避」——skipped 不写 lastDailyDate + 5 分钟退避 + isDailyDue 认退避；
通道全失败下一轮重试、连续 2 次拉长到 10 分钟；巡检页保存**必须带 daily**（原断言是「不应带」，反过来）。

## 2.1.29 — 宠物检测（猫 / 狗）：画面里出现就记一条事件 + 录一段

**需求（2026-12-23）**：家里有猫狗，想知道它们什么时候出现过。**不需要精确统计，
「能检测到宠物活动视频」就行** —— 于是阈值放最松、只回答「有没有」。

**做法**：新模块 `src/media/pet.js`，和 `motion.js` 同一套骨架（ffmpeg 子进程 +
`setHandler/sync/status` + 「静默切段」），只把「变化像素占比」换成「YOLOv8n 置信度」。

| 层 | 改动 |
|---|---|
| `src/media/pet.js`（新） | 1 fps 拉子码流 → ffmpeg 直接吐 640×640 **rgb24 裸流**（不走 jpeg，省一个解码依赖）→ onnxruntime-node 跑 yolov8n.onnx → 取 COCO 15(cat)/16(dog) 最高置信度 → ≥0.25 算命中 → **静默 20 秒才算新的一次出现** |
| `src/db.js` | v7：`channels` 加 `pet_detect` 列（默认 0） |
| `src/sys/alerts.js` / `notify.js` | 事件类型加 `pet`（事件中心可筛、summary 可统计、推送文案「宠物检测」） |
| `src/index.js` | 接线：命中 → `alerts.pet` + **`scheduler.noteMotion`** —— 事件录像 hold、`motion_spans`、回放「仅事件录像」筛选全部复用，**没建新表** |
| `src/api/channels.js` | 通道字段 `petDetect` 读写 |
| `src/api/events.js` | `/api/pet/status`（每路帧数 / 推理耗时 / 命中数 / 错误） |
| `public/` | 通道编辑加「宠物检测」勾选框；事件中心加筛选项 + 概览卡 + 配色；告警设置加事件勾选 |
| `build.sh` / `tools/prepare-pet.sh` | 校验并裁剪推理运行时（只留 linux/x64 三个文件，删掉 271MB CUDA）；模型 13MB |

**为什么「宽松」不等于「乱报」**：阈值 0.25 + 单帧命中即算（motion 要 15 帧里 4 帧）。
实测同一张 dog 图在 640/480/320/240 四档分辨率下置信度 0.93 / 0.93 / 0.92 / 0.92，
非宠物画面（人+车）0.0005、空白帧 0.00001 —— 离误报还有两个数量级余量。

**踩过的坑**：YOLOv8 输出 `[1,84,8400]` 的前 4 行是 `cx,cy,w,h`，**类别 0 在第 5 行**
（通道偏移 = `cls + 4`）。直接拿 COCO 类号当行号会错位 4 类 —— dog 的 0.933 被读成 0.026，
差点以为模型不行。

**依赖（不入库）**：`tools/prepare-pet.sh` → `node_modules/onnxruntime-node`（47MB）
+ `models/yolov8n.onnx`（13MB）。fpk 体积 96MB → 约 130MB。

**新增自检 4 条（47 → 51）**：pet 取流/抽帧/阈值常量；静默 20 秒分段；
真实模型加载 + 空白帧不误报；db v7 + pet 事件可查可统计。

## 2.1.28 — 实况改走 WebRTC（WHEP）：延迟 3~5 秒 → 0.3~1 秒，HLS 保留兜底

**现场（2026-12-20）**：云台「按了没反应」的根因是实况延迟 3~5 秒（分片 2s × 缓冲 1~2 个 + 切片延迟）。
实测各环节耗时后，唯一能把延迟砍到 1 秒内的手段是让实况不再走 HLS，而是走 MediaMTX 自带的 WebRTC。
（MediaMTX 一直支持，之前是 `webrtc: no` 关着的。）

| 层 | 改动 |
|---|---|
| `src/config.js` | 新增 `mediamtx.webrtc`（默认 **true**，`NVR_WEBRTC=0` 或 `nvr.conf` 里 `webrtc=false` 关掉）、`mediamtx.webrtcUdpPort`（默认 **8189**，`NVR_WEBRTC_UDP_PORT`） |
| `src/media/mediamtx.js` | `webrtc: yes` + `webrtcAddress: 127.0.0.1:8889`（握手只绑本机，由 8080 反代）+ `webrtcLocalUDPAddress: :8189`（**ICE 必须监听 0.0.0.0**，绑 127.0.0.1 浏览器永远收不到媒体包）+ `webrtcIPsFromInterfaces: yes`（候选地址取 NAS 网卡 IP）。关掉时三行都不写 |
| `src/media/webrtc-proxy.js`（新） | `/webrtc/*` → MediaMTX 8889 的 HTTP 反代。三件事：SDP 原文转发；响应 `Location: /<path>/whep/<id>` 补回 `/webrtc` 前缀（否则浏览器关会话的 DELETE 会 404，会话泄漏）；引擎的 JSON 错误原样透传，前端据此回退。引擎没起来给 **502 + JSON** |
| `src/index.js` | `/webrtc/*` 路由（和 `/hls/*` 一样先 `rtspProxy.touch()` 按需拉流）；**poll 里认 `webRTCSession` reader 续空闲计时** —— WHEP 握手只有一次请求，之后浏览器只发 UDP，不认 reader 的话按需拉流的 ffmpeg 会在 20 秒后被当「没人看」掐掉，画面直接黑 |
| `src/api/live.js` | `/api/live/:id/url` 下发 `webrtc` 与 `/webrtc/<path>/whep`；`/api/live/status` 的 `engine.webrtc` 让前端知道服务端有没有开 |
| `public/player.js` | 新增 WHEP 客户端：`RTCRtpReceiver.getCapabilities` 先探编码能力（H.265 只有 Chrome 136+ / Safari 18+ 且带硬解）、只在局域网 host 下试（候选是局域网 IP，外网域名白等 4 秒超时）、**任何一步失败/超时 4 秒/ICE failed 都自动回退 HLS**、销毁时 `DELETE` 掉引擎侧会话。调试开关：`?rtc=0` 强制 HLS、`?rtc=1` 外网也强试 |
| `public/app.js` | `applyLiveStatus` 收到 `engine.webrtc === false` 就置 `window.NVR_WEBRTC = false`，前端直接走 HLS |
| `public/app-shell.css` | 实况格右上角小角标「WebRTC」（走 HLS 时没有），排障/对比延迟一眼可见；`player.stats()` 也多了 `mode` 字段 |

**为什么不是全量 WebRTC**：H.265 在 WebRTC 里只有 Chrome 136+ / Safari 18+ 且带硬件 HEVC 解码才出现在 SDP 里，
Firefox / Edge / 旧版 Chrome / 没硬解的机器一律拿不到 —— 这些机器自动留在 HLS 路，功能不减。

**新增自检 3 条（44 → 47）**：mediamtx 的 WebRTC 三行（开关两态）；webrtc-proxy 的假引擎端到端
（SDP 原文转发 + Location 补前缀 + DELETE 路径 + 400 透传 + 引擎挂了 502）；player.js 静态断言
（能力探测、`/webrtc/<path>/whep`、回退 HLS、DELETE 关会话、`NVR_WEBRTC === false`、握手超时兜底）。

**端口**：对外仍只有 **TCP 8080**；新增 **UDP 8189** 仅供浏览器直连收媒体包（不占 TCP）。路由器/防火墙若拦 UDP，前端会自动退回 HLS，不会黑屏。

## 2.1.27 — 云台面板整体放大一倍（按键 30px → 60px），尺寸改由 `--ptz-key` 单变量驱动

**现场（2026-12-20）**：2.1.26 装上后反馈「面板比较小」。**同版本号应用中心不认升级**，所以 bump 到 2.1.27。

- **尺寸变量化**：`.ptz-panel` 上新增 `--ptz-key`（按键边长）/ `--ptz-gap`（间距），
  其余全部派生 —— `grid-template-columns:repeat(3,var(--ptz-key))`、字号 `calc(var(--ptz-key)*.4)`、
  「停止」`*.27`、变焦条高 `*.8`、圆角 `*.17`。**以后想再大再小只改一个数**，不用满文件找 px。
- **桌面**：按键 `30 → 60px`，整块 `112×143 → 218×274`（≈1.92 倍）；内边距 `6 → 10`、
  圆角 `12 → 18`、磨砂 `blur(6) → blur(10)`、离边 `14 → 18px`。
- **手机 / 平板（≤820px）**：只覆盖变量 `--ptz-key:44px`（≈1.5 倍，整块 `162×203`）。
  390px 宽的屏上按 2 倍算会吃掉一半画面，所以这里收了一档；要全量 2 倍改一个数字即可。
- 自检仍 **44 项全绿**（2.1.26 那条用例里加了两个断言：`--ptz-key:60px` 存在、`.ptz-pad` 用变量排布，
  防止以后被改回硬编码像素）。Chromium 无头实测数据见上。

## 2.1.26 — 云台控制改成「浮在实况画面上的半透明面板」（不再弹窗，去掉预置位/速度/说明文字）

**诉求（2026-12-19）**：原来点工具栏「云台」会弹一个居中大弹窗，把画面挡死；要一边看画面一边调镜头，
弹窗反而碍事。改成**贴着实况画面右下角的常驻浮层**，半透明 + 磨砂，画面从按钮间透出来。

**只动前端三个文件（`index.html` / `styles.css` / `app.js`），后端零改动，其他页面不受影响：**

| 改动 | 说明 |
|---|---|
| 面板位置 | `#ptzPanel` 从「JS 动态生成弹窗内容」改为**静态写在 `#page-live .viewer` 里**，`position:absolute` 贴右下角（桌面 `14px`，手机 `8px`），默认 `hidden` |
| 开关 | 工具栏「云台」按钮改成**开/关面板**（按钮 `active` 高亮），不再调 `openModal` |
| 作用对象 | 面板跟着**当前选中的那一路**走：点画面格子、点左侧通道树，都会 `ptzSyncTarget()` 重新校验该通道云台是否可用；不可用则整块按钮置灰 + toast 说明原因 |
| 控件精简 | 只留 **方向 8 键 + 停止 + 变焦 ±**；预置位列表、「存点」、速度滑条（固定 `0.6`，原默认值）、底部说明文字全部移除 |
| 反馈方式 | 面板里不再放文字（会糊在画面上），出错一律走 `toast()` |
| 手感 | 保留「按住走、松开 130ms 后停」+ 8 秒兜底自动停；**关面板 / 切页时补发一条 stop**，避免云台一直转 |
| 定位基准 | `.viewer` 原本没有 `position`，新增的 `position:relative` **只限 `#page-live .viewer`**——回放页的 `.pb-viewer` 里有一堆绝对定位子元素，不能被顺手改掉 |

**顺手做的清理**：删掉只为弹窗服务的 CSS（`.ptz-wrap` / `.ptz-presets` / `.ptz-savebtn` / `.ptz-tip` / `.ptz-err` 等
约 50 行），新增 `.ptz-panel` 一套；移动端断点里的 `.ptz-pad` 尺寸从 `64px` 收到 `28px`。
`openPtzModal()` 与预置位那套逻辑（含 `setpreset`）整体删除——预置位后端接口仍在，只是前端不再暴露。

**自检 43 → 44 项**：新增一条静态用例锁住「面板在实况 `.viewer` 内且默认 hidden、控件恰好是
8 方向 + stop + zoomin/zoomout、`openPtzModal`/`ptzSaveBtn`/`setpreset` 已不存在、定位基准只限 `#page-live .viewer`」。
Chromium 无头实测：桌面 1280×860 下面板 `112×143`、距右/下各 `14px`；390×844 手机下 `100×129`。

## 2.1.25 — 实况延迟：hls.js 参数收紧（长分片下延迟被放大 3~5 倍）+ 长分片角标点出「摄像机 GOP 过长」

**现场（2026-12-19）**：用户反馈实况画面「延迟超过 1 分钟」。排查结论：**NAS 侧不是瓶颈**
（16 核 load 0.67、6 路 rtsp 代理 ffmpeg 全是 `-c:v copy`、`transcoding: 0`），真凶是
ch03 客厅（192.168.11.42）主码流「智能编码」`smart_codec` 又变回 `on` → GOP 12 s →
MediaMTX HLS **只能在关键帧处切片**（`hlsSegmentDuration: 1s` 只是下限）→ 分片变 12 s
（其余 5 路都是 2 s）→ 播放器再往后垫 2 个分片 = 稳态 ~36 s，漂到 `liveMaxLatencyDurationCount`
（5 个分片 = 60 s）才追帧，用户看到的就是「超过 1 分钟」。摄像机侧已当场把 `smart_codec` 置回 `off`。

**本次只动播放器参数（`public/player.js`，后端零改动）：**

```
liveSyncDurationCount      2 → 1     // 分片 2s 时起步延迟 ~6s → ~4s
liveMaxLatencyDurationCount 5 → 3    // 漂移上限 5 个分片 → 3 个分片（6s）就追
maxLiveSyncPlaybackRate    （新增）1.5 // 落后时 1.5 倍速追帧，不再干等
```

- **长分片角标**：`LEVEL_LOADED` 拿到 `details.targetduration > 4` 时，在画面底部压一条
  「分片 13s · 实况延迟约 26s+（摄像机 GOP 过长，查「智能编码」）」（`.cell .cell-lag`，
  `app-shell.css` 新增样式；`destroy()` 一并清掉）。这样下次摄像机把智能编码自己开回去时，
  实况页直接点出根因，不用再靠人肉排查。
- 不改 HLS 分片策略（`hlsSegmentDuration: 1s` 已是下限，切不动是摄像机 GOP 的事），
  也不动回放转码那条 Hls（它读的是转码后 1s 分片）。
- 自检仍 43 项（前端改动，无服务端用例受影响）。

## 2.1.24 — 应用中心元数据：开发者改 uncle13，开发者链接指向 GitHub 项目

`onenvr/manifest` 纯元数据改动，应用代码/数据库/自检零变化（自检 43 项仍全绿）：

```
maintainer            = uncle13
maintainer_url        = https://github.com/st1341815/OneNVR
distributor           = uncle13
distributor_url       = https://github.com/st1341815/OneNVR
```

- 原 `maintainer` / `distributor` = 「拉丁谈投影」，且没有 `*_url` 字段 —— 飞牛应用中心里
  开发者名旁边没有可点的链接。现在两处都改成 `uncle13`，`maintainer_url` / `distributor_url`
  指向 GitHub 项目地址（字段名按飞牛 `/var/apps/*/manifest` 里其它三方应用的写法）。
- 已装 2.1.23 的机子：`/var/apps/onenvr/manifest` 里存的还是旧开发者与无链接，需要装这版
  才能看到新元数据（同版本号重打包应用中心不认升级，故按版本 bumped → 2.1.24）。
- 顺带把 GitHub 仓库 About 的 Website 从 releases 页改成项目主页地址。

## 2.1.23 — 事件时段改「常开预录」（方案 B）：事件录像不再丢开头那 0~2 秒

**现场**：2.1.20 之后事件录像仍然丢画面头：2.1.19 前是 0~12 秒，关掉智能编码把 GOP 压到 2 s 后
剩 **1.03 s**（`docs/plan-event-recording-followup.md` 第 7 节）。根因不是触发慢，而是
MediaMTX「命中才开录」→ 起录落在 GOP 中间 → **视频轨要等下一个 I 帧才写**（段头那几秒只有音频）。
GOP 已经没有更小的旋钮了，只剩方案 B：**常开预录**（事件前那一段本来就在录，不再等关键帧）。

**改法**：

- **事件时段常开预录**：`scheduler.evaluateRecord` 里 `motion` 时段的 `want` 从
  「`isMotionHold(name)`（命中后 60 秒内才开录）」改成「通道开了移动侦测就开着录」
  （`!!ch.motion && record_mode ∈ {motion, both}`）。没开移动侦测的事件时段仍不录
  （永远不会有事件 = 白写盘），录像状态页给 warn `motion-off` 提示去开侦测。
- **空白预录段自动删**：`indexRecordings` 扫到新段时，整段落在事件时段里、且没有任何移动侦测
  时间窗与它相交（`scheduler.isIdlePreRoll`）→ **删文件，不写索引、不入归档队列**。
  常开只花写入量、不占盘（占盘结果等价于旧版「没事件就不录」）。
  正在写的段先不判：事件时段的段 mtime 距今 ≤ 120 s 就跳过（moov 在文件尾读不出真时长）；
  定时录像的段不设等待（照旧马上索引）；不在事件时段的段、手动录像期间都不删。
- **`motion_spans` 表（db v6）**：`events` 只在「新段」记一条（静默 12 秒才算新事件），人一直在
  画面里走动几分钟只有开头一条 —— 拿它当事件窗会把长活动的后半截漏掉。新增 `sys/motionSpans.js`：
  `scheduler.noteMotion` 每次命中调 `hit()`（一段活动一行，首帧 `start_ts`，每次命中把 `end_ts`
  往后推，按事件时间 10 秒节流落盘），过 hold（60 秒）无命中由 `settle()` 封口（`end_ts` = 末次命中）。
  **时间窗 `[start_ts, end_ts + 60s + 5s 余量]` 是「回放打标」与「空白段判定」共用的唯一口径**
  （留下的段 == 标成事件录像的段）。v6 迁移把旧 `events(type=motion)` 逐条补成 `[ts, ts]` 的 span，
  与升级前窗口等价（旧数据回放打标不变）。
- 回放页「仅事件录像」打标（`playback.motionWindows`）改查 `motion_spans`；
  录像状态页诊断删掉「等待画面变化才录」这条 idle（事件时段现在一直在录），
  换成「事件时段要靠移动侦测，但这一路没开移动侦测」；录像计划页事件录像说明改写为
  「常开预录 + 只保留有变化的时间段」。
- 数据维护 `maintain()` 跟着录像保留期清 `motion_spans`（`max(retention_days) + 7 天`）。
- 健康计数 `scheduler.getHealth().idleRemoved`（`/api/system/info.recording`）累计清掉多少空白预录段。

**没变的**：`timed` 时段的段照旧马上索引（不走 120 s 等待）；`motion` 通道的断流清单口径（2.1.22 起照常记账）；
`record_mode` 语义（`timed` 只认定时时段、`motion/both` 才认事件时段）。

**自检 41 → 43 项**：`playback: 段按移动侦测区间打 type` 改成按 `motion_spans`（一段活动两次命中
只出一个窗；窗口终点 = 末次命中 + 60s + 5s；跨窗/窗后段判定）；新增
`scheduler: 事件时段常开预录`（开侦测 desired=true、没开 false、命中后仍 true）与
`scheduler: 事件时段的空白预录段自动删`（空白段删文件且不入索引 / 与事件窗相交的段留 /
刚落盘的不删 / 非事件时段的段不删）。

## 2.1.22 — 断流清单不再按录像模式过滤：事件录像（motion）通道的空档也照常记账

**现场（2026-12-18）**：概览页「断流清单」永远空，而 48 小时里三路各有几百到上千段录像。
排查结论：三路通道录像模式都是 `motion`（事件录像），而 `monitor.cfg.motionSkip` 默认 `true`，
`stats.computeOutages()` 的通道循环开头就 `if (motionSkip && mode === 'motion') continue;`
把三路全跳过了 —— 清单空、分档计数全 0、「从未录像」也是空；顺带「断流巡检」告警对这三路同样静默。

**口径纠偏（按用户的设计理念）**：断流的定义就是**「这段时间没有录像文件」**，与录像模式无关。
定时录像有缝是断流，事件录像没触发就是这段时间没录像，一样要记账 —— 用户就是靠断流来看
「摄像头录像是不是在正常运行」的。

**改法**：

- `stats.computeOutages()`：删掉 `motionSkip` 分支，只保留 `未启用 / record_mode = off` 两种
  不参与；`motionSkip` 这个入参保留但不生效（老调用点传了也不会错算）。
- `monitor.outages()` 不再往 `computeOutages` 传 `motionSkip`。
- **断流告警（推送）口径不变**：`findOutages()` 里 motion 仍然跳过 —— 30 分钟阈值套在事件录像上
  必然天天误报（实测放开后 48 小时 184 条、最长一条 30 小时）。所以 `motionSkip` 现在的语义
  只剩「**不推断流告警**」：清单照记、告警照旧跳过；要 motion 通道也告警把勾去掉即可。
  界面勾选框文案改为「事件录像（motion）模式不发断流告警（断流清单照常记录）」。
- 概览页断流清单副标题补一句口径：「所有录像模式都计入（含事件录像的空档）」。
- 嫌 motion 空档噪声多 → 调「断流清单最小间隔」（`outageFloorMin`，默认 2 分钟）。

**实测（线上库快照离线复算，48 小时窗口）**：修后 `counts = all 184（≤10 分 109 · 10–30 分 49 ·
30–60 分 16 · >1 小时 10）`，最长 ch02 主卧 1800 分钟、ch02 658 分钟、ch03 393 分钟、ch01 321 分钟。

**自检 40 → 41 项**：新增 `stats: 断流清单不看录像模式（事件录像通道也要记账，2.1.22）`——
同一份录像只改 `record_mode`，`motion` 与 `timed` 的 `items`/`counts` 必须逐字段相同；
再传一次老参数 `motionSkip: true` 结果不变。

## 2.1.21 — 录像日报只留一处入口：整块搬到「配置 · 录像巡检」，告警通知页不再有日报配置

**现状（2.1.14 起的两处重复）**：「配置 → 录像巡检」里有一对「启用每日日报 / 日报推送时间（HH:MM）」，
「配置 → 告警通知」里又有一张「录像日报」卡片（开关 + 时间 + 推送内容勾选 + 预览 / 立即推送 / 保存）。
两处写的是同一份 `monitor.cfg.daily`，用户不知道改哪个才算数，巡检页那对控件还**不带内容项**——
在巡检页点一次「保存」只会提交 `{enabled, time}`（后端 `validate` 对不传的 `items` 保留原值，内容不会被清空，
但界面上完全看不出内容项的存在）。

**改法（纯前端，无接口 / DB 改动）**：

- **告警通知页**：删掉整张「录像日报」卡（`dailyCardHtml()` / `paintDailyCard()` 不再在这里调用），
  「保存并应用」也不再顺带 `saveDaily`；进入该页不必再拉 `/api/monitor/config`。
  推送通道、推送事件勾选、限流、免打扰一律不变。
- **录像巡检页**：删掉旧的「启用每日日报」「日报推送时间」两个控件（以及页头那个重复的「立即推送日报」按钮），
  把告警通知页的日报卡**整体搬进来**——启用开关、推送时间、推送内容 5 项勾选、
  「预览日报 / 立即推送昨天的日报 / 保存日报设置」三个按钮和预览区，全部按原样工作（同一份 `monitor.cfg.daily`、
  同一个 `PUT /api/monitor/config`、同一个 `POST /api/monitor/report[/preview]`）。
  巡检页的「保存」只管巡检阈值那几项，不再提交 `daily`（不传 = 后端保留现值）。
- **权限**：巡检页对操作员也可见，但 `PUT /api/monitor/config` 与 `POST /api/monitor/report` 只开给管理员，
  所以非管理员进巡检页时「保存日报设置 / 立即推送」两个按钮置灰并提示「仅管理员可以修改」。
- 卡片说明文案由「上面『推送哪些事件』」改成「『配置 → 告警通知』的『推送哪些事件』」（引用已不在同一页）。

**自检 39 → 40 项**：新增 `ui: 录像日报只在「配置 · 录像巡检」一处配置`——按面板函数体切分 `monitor.js` 做静态断言：
巡检页必须渲染并绑定日报卡（含 `nfDailyOn` / `nfDailyTime` / `nfDailyItems`）、旧的
「启用每日日报」「日报推送时间」「monDaily*」必须已删、巡检页保存不得带 `daily`、
告警通知页不得再出现 `dailyCardHtml` / `paintDailyCard` / `saveDaily`。

## 2.1.20 — 修「摄像头自带检测有人、OneNVR 没反应」：指标换成「变化像素占比」+ 分数不再被 4K 缓冲压住 + 回放「仅事件录像」不再是死代码

**现场**（2.1.19 装机后，2026-12-18）：摄像机 App 报了移动侦测、本地卡也在录，OneNVR 三样都对不上：
1. 事件中心没有那次动作；2. 回放页把「类型」筛成**仅事件录像**永远是空列表；
3. 事件中心里能点开的那几个（ch01 15:32:16 / ch02 15:01:15 / ch03 15:40:17），
   录像里逐帧算变化像素占比 **最大 0.06%~0.09%** —— 全段等于静止空房。

**根因**（三条独立断链，同一次排查一起逮到）：

1. **`metadata=print:file=-` 是 AVIO 缓冲写**。实测连跑 **160 秒 stdout 一个字节都不出来**，
   只有 ffmpeg 退出才 flush。于是分数行全堆着：事件实际是在 **ffmpeg 退出那一刻**被
   成批喂进 `onLine` 才「触发」的，比动作晚几分钟 —— 录像从触发才起录，自然拍不到人。
   这条从 2.1.17 就在这里，2.1.18 加连续帧确认也没暴露它。
2. **指标选错**：`scene` 分数是「整帧平均亮度变化 /255」，是**全画面平均**。本机三路
   TP-Link HEVC 子码流（320px/3fps）同一批素材实测：

   | 素材 | scene 指标 | 变化像素占比 |
   |---|---|---|
   | ch01 大门 静噪 | p95 0.66% / max 0.67% | p95 0.017% / max 0.031% |
   | ch02 主卧 静噪 | p95 2.10% / max 2.64% | p95 0.091% / max 0.220% |
   | ch03 客厅 静噪 | p95 1.65% / max 1.73% | p95 0.095% / max 0.206% |
   | ch03 客厅 13:00 有人 | p95 0.71% / max 1.11% | p95 1.62% / max 4.87% |

   旧指标下「客厅有人」比「客厅静噪」还低（0.71% < 1.65%），**信噪比 ≈1**；
   噪声来源是 HEVC 子码流的解码错帧（70 秒 21 次 `Could not find ref with POC`），
   一帧坏掉就把整幅亮度抖一下。阈值怎么调都是要么漏报要么误报。
3. **回放页「仅事件录像」是死代码**：`/api/playback/segments` 返回的段从来没有 `type`
   字段，前端 `s.type === 'motion' ? 'motion' : 'timed'` 恒为假 → 筛选必空。

**修法**：

- **换指标**：`format=gray → tblend=difference → lut(差>20/255 记 255) → signalstats`，
  分数 = `YAVG/255` = 变化像素占比。静噪上沿 0.22%、真活动 p95 1.6%/max 4.9%，
  分离度 10~20 倍。阈值映射：`1 → 0.0120`、`50 → 0.0075`、`70 → 0.0057`、`100 → 0.0030`
  （最灵敏一档仍高于实测静噪上沿）。
- **确认逻辑**：3 帧 2 帧 → **15 帧（5 秒）里至少 4 帧超阈**，单帧尖峰彻底过不了；
  起流头 2 帧（IDR 前残帧）不参与判定；**事件时间回溯**到窗口里最早那帧超阈的时间
  （`info.at` → `alerts.record(..., at)`），事件不再比动作晚一两秒。
- **分数走 av_log 逐行 flush**：`metadata=print:key=lavfi.signalstats.YAVG`（不带 `file=`）
  + `-loglevel info -nostats`，读 stderr；`onLine` 改成「包含」匹配（行首有
  `[Parsed_metadata_6 @ 0x..] ` 前缀），解码报错行落 `st.stderr` 供排障。
- **段打标**：`/api/playback/segments` 按 `events`（type=motion）给段算 `type`，
  窗口 = `[事件时刻, 事件时刻 + MOTION_HOLD_MS(60s) + 5s]`，与段有交集即 `motion`。

**验证**：

- 本机 spawn 真流 45 秒：样本数每秒稳定 +3（flush 正常），静噪 max 0.26%，
  `fired 0`；改前同一条命令 45 秒 **0 字节输出**。
- ch03 客厅 13:00 真实活动段：0.5% 阈值下 76/214 帧超阈、连续段 5~23 帧 → 必触发。
- 自检 38 → **39 项**（新增：阈值/滤镜/缓冲口径、噪声不触发 + 真活动触发 + 时间回溯、
  av_log 前缀解析与解码报错分流、segments 段打标）。

## 2.1.19 — 修「事件录像触发了，但回放画面是静止的」：段头那一串纯音频碎块把索引和 ffmpeg 都堵死了

**现场**（2.1.18 装机后）：事件中心有记录、录像文件也在（`ch03/2026-12-18/2026-12-18_14-29-28-888180_+0800.mp4`，
5.3 MB / 62 秒 / 1294 帧），但**回看时画面不动**。文件本身是好的（ffmpeg 完整解码 1294 帧无错）。

**根因**（两处叠加，同一个诱因）：

MediaMTX 这一段的 moof 顺序是 **9 个纯音频碎块 → 之后才是视频+音频交错**（58/64 个碎块带视频）：

```
moof#0..#8  : tf = [{tid:2, dts:0}]               ← 只有音频轨
moof#9      : tf = [{tid:1, dts:872887}, {tid:2, dts:147456}]   ← 视频从这里才开始
```

1. **位置索引整体判死**：`buildIndex` 要求「每个 moof 都必须有主轨的 tfdt」，缺一个就 `return null`。
   于是这段建不出索引 → 回放退回 **MediaMTX record playback 接口**；而引擎
   playback 在这种段上只吐几百字节就结束 → 画面静止 / 黑屏。
2. **即便建出索引，画面也要晚 9 秒**：视频碎块的 `tfdt` 基准是 872887 而不是 0，
   直接拼流时时间轴从 0 起、画面从段内 +9.698 秒才出现（实测 ffmpeg `start 9.698744`）。

**修**：
- `media/recordingIndex.js` `buildIndex`：**允许前面缺主轨，只保留含主轨的碎块**
  （纯音频碎块的数据与视频碎块覆盖同一时间段，丢掉不影响画面）；
  索引里记 `skipped`（跳过几个）和 `fileSize`。`INDEX_VER` 3 → 4，老侧车自动重建。
- 新增 `getAligned()` / `writeAligned()`：对 `skipped>0`（或探测读不了的）段，
  用与线上**同一个拼流函数**生成一份「tfdt 归零到首个视频碎块」的对齐副本，
  落在 `dataDir/rec-align/`（原子 rename、并发去重、命中刷新 mtime、1 小时没访问自动清）。
  **只改 moof 里 mfhd 序号与 tfdt 那几个 4/8 字节，mdat 一个字节不动** —— 不解码、不转码，
  1 分钟段约 20 毫秒。
- `api/playback.js`：`/api/playback/file`、`/api/playback/clip` 两处取流都先过
  `alignedIfNeeded()`；另加 `probeDecodable()`——拼流后顺手让 ffmpeg 只解封装
  （`-c copy -f null`，约 15 毫秒），读不了就 `markBad()` 记进侧车，下次直接走副本。
- `scheduler.js`：启动时与 6 小时一轮清理 `rec-align/` 孤儿副本。

**验证**（真实文件，`ch03` 那段）：
- 修前：索引 `null` → 引擎 playback → 画面静止；
- 修后：索引 55 个碎块、`skipped=9`；对齐副本 5.33 MB，
  `Duration 00:00:52.42, start 0.000000`，ffmpeg 完整解出 **1294 帧**（与原文件一致）。

**自检** 37 → **38 项**：新增「段头一串纯音频碎块也能建索引 + 生成对齐副本」，
断言 `skipped=3`、对齐副本结构正常、结构正常的段不多此一举。

## 2.1.18 — 修「motion 通道一旦被重建就变 7×24 长录（事件表还是空）」+ scene 阈值二次标定（连续帧确认）

**现场**（2.1.17 装机后）：3 路 `record_mode=motion` + 全天 `motion` 计划，侦测 ffmpeg 在跑、
运行日志也有「画面变化」提示，但两个症状并存：
1. **ch01 / ch03 从 12:08 一路录到 13:30**（每路 50+ 段/小时），而 `events` 表照旧 0 行；
2. **ch02 有人走动也不触发**——30 秒实测 85 帧里只有 9 帧超阈。

**根因 A（长录）**：`record` 字段有两个写入口（`buildConfig` 全量配置、`buildPathConf` 单路重建），
但它们**只看 `record_mode`**，写成 `record_mode !== 'off'`。
而调度器 `scheduler.js` 的 `applied` 缓存记的是「按计划算出来的结果」（此刻无人动 → false）。
于是「改一次通道 / 启停一次 / 引擎重启」→ 单路被重新下发成 `record: true`，
而调度器以为「已经关了」→ 之后每轮 tick 都判定「状态一致」→ 再也不纠正 → 这一路从此一直录。
**修**：新增 `mt.setDesiredResolver()`，`scheduler.js` 启动时把「这一路此刻到底该不该录」
（计划时段 + 移动保持 + 手动覆盖，唯一权威）注册给 MediaMTX 层；
`buildConfig` / `buildPathConf` 一律改为 `record = shouldRecord && desiredNow(path)`。
重建不再和调度器打架。

**根因 B（阈值）**：2.1.17 把灵敏度 50 档定在 **0.0185**，而同一台机器上三路静噪差一个数量级
（30 秒分布，2026-12-19）：

| 通道 | 中位数 | p95 | 最大 | 超阈帧 |
|---|---|---|---|---|
| 01 大门（静止） | 0.0002 | 0.0063 | 0.0064 | 0/89 |
| 02 主卧（有人走动） | 0.0012 | 0.0197 | 0.0257 | 9/85 |
| 03 客厅（电视在放） | 0.0004 | 0.0170 | 0.0177 | 0/90 |

0.0185 正好压在客厅噪声上沿**下 0.0008** → 电视换画面那种单帧尖峰天天误报的顾虑逼着阈值不能降，
降了就假触发，不降就一次都不触发。**死结**。
**修**：把「抗尖峰」从阈值搬到**连续帧确认**——
- ffmpeg 滤镜从 `select='gt(scene,th)'` 改成 `select='gte(scene,0)'`（每帧都吐分数，不再靠滤镜做判定）；
- `onLine()` 里攒 3 帧窗口（fps=3 → 1 秒），**至少 2 帧超阈**才 `fire()`——电视换画面只有单帧尖峰，过不了；
- 阈值整体下调一档：`1 → 0.030`、`50 → 0.018`、`100 → 0.006`；
- 每次确认成立都调 `fire()` 刷新录像保持（人一直在画面里不会 60 秒断，2.1.17 的行为保留）。

**顺带**：`/api/motion/status` 每路新增 `frames` 与 `stats`（最近 60 秒分数的 `n/p50/p95/max`）——
下次调灵敏度直接看数据，别再凭感觉。`motion.buildArgs()` 的 `sensitivity` 形参保留但不再使用（兼容既有调用方）。

**自检** 36 → **37 项**：改写「阈值标定」与「持续走动分段」两个用例
（单帧尖峰不触发 / 3 帧里 2 帧超阈才记事件 / 分数分布统计），新增 `mediamtx` 的
「路径重建时 record 听调度器的」回归用例（desired 无人回答时一律 `record: no`）。
**顺手修掉自检的老 flake**（与上面两条无关，但一直让 `node --test` 1/4 概率炸）：
`util/archiveFs.js` `getRange()` 旧写法是 `fs.createReadStream(abs, { fd: fh.fd, autoClose:true })`，
fd 被关两次（流结束关一次，`FileHandle` 被 GC 时又 close 一次）→
`EBADF: Closing file descriptor N on garbage collection failed`。
改成 `fh.createReadStream({ start, end, autoClose:true })`（Node ≥ 16.11，本应用要求 ≥ 22.5），
fd 只归 FileHandle 管一次。连跑 6 次自检 37/37 全绿。

## 2.1.17 — 修「开了移动侦测、画面也在动，但一次都不触发」：scene 阈值高了一两个数量级

**现场**（2.1.16 装机后）：3 路都设了 `record_mode=motion` + 全天 `motion` 计划 + 移动侦测开（灵敏度 50）；
侦测 ffmpeg 三路都在跑（拉 `chNN_sub`），但 `events` 仍 0 行、**11:10 之后 0 段录像**（旧录像只到 11:09:51 停服那一刻）。

**根因**：ffmpeg 的 `scene` 分数是「整帧 luma 平均变化 / 255」，不是「变化像素占比」。
旧映射把灵敏度 50 档标成 **0.19**（≈ 整帧平均亮度变化 48/255）——那几乎是「换镜头」级别的变化。
在本机 3 路 TP-Link 子码流上实测（`fps=3,scale=320:-2`，2026-12-18）：

| 场景 | scene 分数 |
|---|---|
| 夜里静止画面（噪点 + fps 重复帧） | 0.004 ~ 0.009 |
| 白天客厅有人/电视（ch03，逐段最高） | 0.05 ~ 0.144 |
| 早上门口光线/人影大变化（ch01） | 0.5 ~ 1.0 |

全天 1330 段录像逐段扫描：除早上那批大变化，其余段最高才 0.14 → **0.19 的阈值永远命中不到** →
不触发 → `alerts.motion` 不调用 → 事件中心空 → `scheduler.noteMotion` 不被调用 →
`motion` 计划时段里 `want = hold && ...` 永为 false → **事件录像一帧都不录**。

**修**：
- `media/motion.js` `thresholdOf()` 重新标定：`1 → 0.05`、`50 → 0.0275`、`100 → 0.005`
  （静噪之上、真人走动之下；注释里留了实测数据，别再凭感觉调高）；
  另外 `null` / 空串（库列没填）按默认 50 档算——旧代码 `Number(null)=0` 会被夹到最不灵敏的 1 档。
- `fire()` / `index.js` handler：**事件按段记（静默 12 秒才算新动作），但「录像保持」每次命中都刷新**。
  旧实现非新段直接 return，人一直在画面里走动超过 60 秒 → hold 过期 → 录像停掉（「只录了一分钟」）。
  现在 `newEpisode` 只是给 `alerts.motion` 用的开关，`noteMotion` 每帧都续。
- 自检 34 → **36 项**：阈值标定（含 null / 越界 / 滤镜参数）、持续走动分段 + 每帧回调刷新。

**现场验证**（装 2.1.17 后）：
1. 镜头前走动 → 运行日志出现 `移动侦测：01 大门 画面变化（灵敏度评分 xx%）`，事件中心出现记录；
2. `curl 127.0.0.1:9997/v3/config/paths/list` 该路 `record: true`，录像目录开始落 1 分钟分段；
3. 走动持续超过 1 分钟时，分段应连续（不再 60 秒就断）。

## 2.1.16 — 修「事件中心永远是空的」：移动侦测拉的子码流代理没被唤起（404 秒退）

**现场**（2.1.15 装机后）：3 路都开了移动侦测、`events` 表 0 行；`mediamtx.log` 里刷屏
`closed: no stream is available on path 'ch01_sub' / 'ch02_sub' / 'ch03_sub'`。

**根因**（两处叠加）：
1. **移动侦测 ffmpeg 拉的是「子码流」path（`chNN_sub`）**，而子码流代理是按需的
   （rtsp-proxy 只在有人看 HLS 时 `touch` 才起 ffmpeg 推流）。侦测进程从不 touch，
   引擎上永远没有 publisher → 侦测 ffmpeg DESCRIBE 直接 404 立刻退出 → 指数退避重试 →
   一路空转，`alerts.motion` 一次都调不到，事件表只能是空的。
2. **没有子码流的通道 path 拼错**：旧 `urlOf` 拼成 `chNN_main`，但引擎上主码流的 path
   就叫 `chNN`（无后缀）——这类通道同样是 404，永远检不到。

**修**：
- `media/rtsp-proxy.js` `reload()`：「侦测要用的那一路」也常驻（`always`）——
  有子码流 → `chNN_sub` 常驻；没有子码流 → `chNN`（主码流）常驻。
  不再依赖有人看画面，侦测进程随时有流可拉；关掉侦测后自动回落按需（空闲即回收）。
- `media/motion.js`：
  - 新增 `pathOf(ch)` 统一 path 命名（`chNN_sub` / `chNN`），`urlOf` 改用它（修掉 `chNN_main`）；
  - 退避策略：代理已在推流（`status().running`）但流还没 ready 时**快速重试 2 秒**
    （最多 10 次），不再让 404 秒退把指数退避顶到 60 秒（否则画面里有人走过也记不到事件）；
  - 找不到 ffmpeg 时打一条 warn（只打一次），不再静默不启动。
- 自检 33 → 34 项：`rtsp-proxy: 开移动侦测的通道子码流常驻`（path 命名、无子码流走主码流、
  开侦测的 `_sub` 常驻且 running、没开侦测的 `_sub` 仍按需、关侦测回落）。

## 2.1.15 — 录像归档：本地缓冲层 → 局域网挂载目录（自动拷贝 / 本地只留热缓冲 / 归档目录可回放可裁剪）

给录像盘减负：封口的录像分段后台拷到 NAS/SMB/NFS 挂载目录，本地只留最近一段热缓冲；归档后的段**仍能回放、时间轴裁剪、导出**。

- **存储管理新增「录像归档」卡片**（配置存 `settings.archive.cfg`，后端 `sys/offload.js` + `util/archiveFs.js`）：
  - 归档模式 `mode`：`off` 关闭 / `fs` 归档到挂载目录（**只支持挂载目录，S3 仅保留字段未实现**）；
  - 归档目录 `fsDir`：下拉选已授权目录或手填绝对路径，校验在飞牛允许目录内（`/vol*` `/mnt/*` `/volume*` `/media/*`）、存在且可写；
  - 本地缓冲上限 `hotMaxGB`（默认 12 GB）、归档保留天数 `keepDays`（默认 30 天，到期删归档对象并删索引行）、
    单次裁剪时长上限 `clipMaxMin`（默认 30 分钟，防超长裁剪把本地缓冲顶爆）；
  - 按钮：保存归档设置 / **测试写入**（写 → 落位 → 读回 → 删除，全链路验证）/ **立即归档**（手动跑一轮）/ **存量回填**（开启归档前已有的本地录像全部入队）；
  - 状态行：已归档 N 段 / 待归档 / 失败重试 / 缺失 / 本地占用（与上限）/ 上次成功时间 / 最近错误；恢复/缺失超阈值转 warn。
- **状态机**（`recordings` 新增 `archive_state / archive_key / archive_etag / archived_at / archive_attempts / archive_next_try`，DB v5 幂等迁移 + `local_deleted`）：
  `'' → queued → uploading → archived | failed`（退避 1m/5m/30m/2h 无限重试）、`missing`（本地文件未归档就没了，告警不重试）。
  - 每 30 秒 tick（`offload.TICK_MS`），**无待办时只查 DB、对归档目录零系统调用**；单飞 + 每步超时（`archiveFs.withTimeout`），挂载卡死只让本轮失败退避；
  - 只归档**封口**的分段（mtime 早于 120s，与 `recordingIndex.WRITING_MS` 一致）；一轮最多传 3 段；上传后附带 `.idx.json` 波形/关键帧索引（上传失败不影响归档判定）；
  - 进程重启回收卡在 `uploading` 的行回 `queued`（`recover`）。
- **本地热清理 `hotSweep`**：本地占用超 `hotMaxGB` 或已归档段超 `hotDays` 才删**已归档**的本地文件并置 `local_deleted=1`；
  **永不删除未归档的本地文件**（写满策略 / 配额 / 保留天数到期都只删已归档或先归档）。
- **归档保留清理 `keepSweep`**：`archived_at` 超过 `keepDays` → 删 `.idx.json` + 归档对象，并置 `deleted=1`。
- **回放 / 导出打通归档段**（`api/playback.js`）：
  - 段列表 `loadSegments` 合并 `archive_state='archived' AND local_deleted=1` 的段（`local:false, archived:true`），本地同时存在则不重复；
  - `GET /api/playback/file`：本地无文件 → `archiveFs.head` + `getRange` 直接流式返回（支持 `Range`，不再 404）；
  - `record-status` 的波形/索引按归档源读取（`archiveFs.makeSource`），归档段也有缩略图与关键帧信息；
  - 裁剪 `POST /api/playback/clip`：命中段逐个解析，本地有走本地，本地无则从归档**临时拷回** `dataDir/tmp` 再交给 ffmpeg，用完即删（`cleanupTemps`，失败路径也删）；归档不可达 / 剪辑超 `clipMaxMin` 给明确 400/503 文案。
- **告警与通知**：`alerts.TYPES` 新增 `archive`（连续失败 / 缺失 / 积压超 4 GB → 记事件 + 推送；恢复补一条），`notify.events` 新增 `archive: '归档告警'`（默认开）。
- **切盘 / 备份口径**：
  - `api/system/storage` 的估算与配额统计按 `local_deleted=0` 走（归档掉的段不占本地余量计算）；
  - `scheduler` 的写满删旧（`deleteOldestFromDisk`）、保留天数清理、垃圾 `.part` 清理都对 `archive_state` 感知：归档到期的行删归档对象，不再只看本地文件；
  - `sys/backup-json.js` 备份表 `recordings` 含新增归档列（`backup-scope` 动态列，恢复不丢）。
- API：`GET/PUT /api/system/archive`（PUT 仅 admin，写 audit）、`POST /api/system/archive/test`、`POST /api/system/archive/run`、`POST /api/system/archive/backfill`。
- 自检 29 → 33 项：`db: v5 迁移（归档字段 + local_deleted）`、`archiveFs: 流式拷贝 + 幂等跳过 + 小读/区间读/原子写/测试写入`、
  `archive: 索引随对象，归档源拼流与本地直读逐字节一致`、`offload: 封口上传 → 热清理只删已归档 → 到期删除归档对象`。

## 2.1.14 — 告警通知页新增「录像日报」自定义模块（推送时间 + 推送内容可勾选）

- **配置 → 告警通知** 里新增一块 **「录像日报」** 卡片（配置仍存在 `monitor.cfg.daily`，与录像巡检页的日报开关是同一份事实）：
  - 启用开关 `daily.enabled`；
  - **推送时间** `daily.time`：`<input type="time">` 原生小时 / 分钟选择（每天按本地时区到点后的第一轮巡检发出，当天只发一次，发失败下一轮重试）；
  - **推送内容** `daily.items`：5 项可多选（至少一项）——
    `summary` 总体概览（通道数 / 平均在线率 / 录像文件数 / 平均在线与闲置 / 最长连续与最长断流）、
    `channels` 各通道明细（每通道在线时长、在线率、文件数、最长断流）、
    `abnormal` 异常通道（在线率 < 98% 或最长断流 ≥ 断流阈值 `thresholdMin`）、
    `missing` 无录像通道（昨天一个文件都没有的启用通道）、
    `storage` 存储余量（录像盘剩余 / 总量 / 已用 % + 按近 7 天用量估算还能录几天）。
  - 按钮：**预览日报**（`POST /api/monitor/report/preview`，按当前勾选临时生成、不推送不改状态）、
    **立即推送昨天的日报**（先存设置再推）、**保存日报设置**。
  - 顶部「保存并应用」也会顺带保存日报设置（日报不合法只提示，不拦通道保存）。
- 后端 `sys/monitor.js`：
  - `DEFAULTS.daily` 增 `items`（默认 5 项全选）；`readConfig()` 对老配置（没有 items / 非法 / 空）回落到默认全选，不把「没配过」当成「一项不推」；
  - 新增 `DAILY_ITEMS` 白名单 + `normalizeDailyItems()`（白名单过滤、去重、按固定顺序排）；
  - `validate()`：`daily.items` 不是数组 / 空数组 → 400 报错（`日报内容至少选一项`）；不传 items 则保持原选择（录像巡检页只发 enabled/time，不会把内容清空）；
  - `buildDailyReport(now, { items, videoDir })` 按选中项拼文本（`统计日期` 恒在第一行），返回 `items`；`storage` 项用 `fnos.statfsOf(videoDir)` + 近 7 天录像字节量估算（无录像时不给天数）；`runDaily` 把 `deps.cfg.videoDir` 透传进来；
  - `toPublic()` 带 `dailyItems`（key / label / desc），前端勾选项标签与后端同一份定义（带前端兜底表）。
- API：新增 `POST /api/monitor/report/preview`（admin / operator；body.items 可选，临时覆盖内容项）。
- 自检 28 → 29 项：`monitor: 录像日报内容项`（校验：非数组 / 空数组拒绝、白名单 + 去重 + 排序；只选 summary 时不出通道行也不出异常/无录像/存储；异常 + 无录像 + 存储 三项的正确文本；不传 items 用配置；老配置默认 5 项）。

## 2.1.13 — 配置备份：恢复不再丢 v2/v4 通道字段 + 凭据密钥随备份 + 保护备份水位

核对「配置备份到底备了哪些配置」时查出 4 处并修掉：

- **`channels` 恢复时丢掉 6 个迁移新增列（bug）**：`BACKUP_TABLES` 是手写的 16 列白名单
  （`sys/backup-json.js` 与 `api/system.js` 各一份），db.js 迁移后加的
  `motion` / `motion_sensitivity` / `onvif_xaddr` / `ptz_token`（v2）、`device_uid` / `ip_follow_at`（v4）
  不在里面。导出是 `SELECT *`（数据其实在备份里），但恢复走 `DELETE` + 按白名单 `INSERT`，
  白名单外的列取列默认值 → 一恢复：`motion=0`（移动侦测计划失效）、`device_uid=''`（IP 漂移自愈失效）、
  `onvif_xaddr=''` / `ptz_token=''`（云台与校时要重配）。
  → 新增 **`sys/backup-scope.js`** 作为「表范围 + 列」唯一定义：导出 `selectAll`（`SELECT *`），
  恢复 `restoreAll`：按 `PRAGMA table_info` 动态取当前库的列，逐行取「备份行实际有的列 ∩ 当前表列」
  再 INSERT（缺列走列默认值、多出的旧列忽略，旧备份不炸）。两处统一调用，db.js 以后再加列自动跟上。
- **摄像机凭据密钥 `cred.key` 未纳入备份**：通道 `main_url/sub_url` 与恢复码（`recovery_enc`）都是
  这把 32 字节 key（`dataDir/cred.key`，AES-256-GCM）加密的，跨机 / 重装后整批密文解不开（只能重填摄像机密码）。
  → 单 JSON 备份 `config.json` 增 `credKey` 字段（新增开关 `backup_include_cred`，默认开，可在备份设置关；
  关掉就不带、恢复时给提示）；恢复时 `applyCredKey`：合法 64 位 hex 且与当前不同才写回，
  旧密钥先留 `cred.key.bak-<时间>`（0600），并调 `secret.resetKeyCache()` 清掉进程内密钥缓存
  （不清会继续用旧 key 去解 → 全解不开）。`/api/system/backup` 导出同口径；恢复成功文案带「凭据密钥已随备份写回」。
- **`backup.state` 不再被旧快照回退**：`PROTECTED_KEYS` 由 `['backup.cfg']` 扩为
  `['backup.cfg', 'backup.state']`，并改成循环回写（当前实例没有该键时保留备份里的值）。
  避免恢复后 `last_backup_day` 回旧日期、当天再重复触发一次定时备份。
- **删死配置 `backup_include_state`**（DEFAULTS 里有但全仓库无人读取、UI 也没开关）。
- UI（`monitor.js`）：备份设置加「包含摄像机凭据密钥（跨机 / 重装恢复要用）」开关；
  对象存储区加提示（备份含告警推送凭据 webhook / 加签密钥 / SMTP 与凭据密钥，注意桶权限）；
  恢复成功的 toast 显示凭据密钥是否随备份写回 + 警告。
- 自检 27 → 28 项：`backup-json: 恢复保留 v2/v4 新列 + 保护 backup.* + 随包 cred.key`
  （模拟「另一台机器」：新 cred.key、6 列清零、backup.cfg/backup.state 换掉 → 恢复后 6 列全在、
  backup.cfg 与 backup.state 不被回退、cred.key 写回旧值；旧备份无 credKey 时给 warning 不炸）。

## 2.1.12 — 告警通知「免打扰开始 / 结束」改用标准时间选择框（HH:MM）

- 配置 → 告警通知 → 推送总开关与限流：`免打扰开始` / `免打扰结束` 从普通文本框换成
  **`<input type="time" step="60">` 标准时间控件**（原生小时 / 分钟下拉，取值恒为 `HH:MM`，与后端
  `^([01]\d|2[0-3]):[0-5]\d$` 校验一致；读回时只认合法 HH:MM，脏值显示为空）。
- 旁边加「清空」按钮：一键置空 = 不启用（留空语义不变），保存时 `.slice(0,5)` 兜底。
- `monitor.css` 新增 `.mon-timepick`：时间框 + 清空按钮同一行、输入框撑满、按钮不折行，`color-scheme:dark`。
- 其余时间字段（每日日报推送时间、配置备份时间）本次不动，仍是原文字框。

## 2.1.11 — 日志页真正倒序（修 splitBlocks 时间戳正则不认方括号）

「日志」页宣称「时间倒序（最新在最上）」，实际打开是正序、最新在最下面。根因：

- 日志落盘格式是 `[2026-12-18 01:17:53] [INFO] ...`（时间戳带方括号），
  而 `splitBlocks` 的首行正则写的是 `^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}`——**没有可选 `[`**，
  一行都匹配不上 → 整个尾部被当成「一个块」→ `.reverse()` 只反转了一个块 = 没反转。
- 修：`LINE_TS = /^\[?\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}/`，带不带方括号都认；
  多行异常栈按块归组、块倒序、块内顺序不变。
- 顺手补边界：尾部 n 行切片可能落在多行块中间，首块不以时间戳开头就整块丢掉（不吐半截栈）。
- 自检新增 `logs: 倒序（最新在最上）+ 方括号时间戳按记录块切分`。

## 2.1.10 — 热力图 7 天 / 30 天统一排列：都按通道从上到下

- 「近 7 天」原来在通道少时会按 `auto-fit` 并排显示多个通道，「近 30 天」才是单列；
  现在两档一致，每个通道一份热力图从上到下依次排列（`.mon-heatgrps.stack` 固定单列，
  不再按行数分支），切档只换日期行数，版式不跳。

## 2.1.9 — 录像覆盖热力图重做（按通道独立展示 + 近 7 天 / 近 30 天切换 + 坐标轴不再错位）

统计页原有的「录像覆盖热力图」只在单日维度工作，选「近 7 天 / 近 30 天」时纵轴还会错位。本次按需求重做：

- **独立时间范围**：热力图自带「近 7 天 / 近 30 天」两档（默认近 7 天，选中态高亮），
  不随概览页上方的 今天/昨天/近7天/近30天 变化；切档立即重新请求并重绘。
- **坐标固定**：横轴固定 00–23 时（每格 1 小时），纵轴为窗口内每个自然日（旧→新，
  7 天 = 7 行 / 30 天 = 30 行），今天一行带 `＊`，未到的小时留白（后端返回 `null`，不当作 0%）。
- **按通道独立视图**：每个通道（只算启用中的）一份 日×24 时 热力图，可并排；上方有通道筛选
  （全部通道 / 单个通道），切换只重绘不重新请求，坐标与格子永远来自同一次响应。
- **后端新接口** `/api/monitor/heat?range=7d|30d`：复用权限裁剪（通道可见范围），
  返回 `rows(日期) / cols(小时) / channels[].cells[日][时]`；同时修掉
  `stats.computeOverview` 的一个根因——调用方只传 `from/to` 没传 `range` 时，旧代码一律按
  「今日」走单日分支，把 7/30 天窗口压成 `通道×小时`（列数 146/698、小时标签反复循环）导致轴错位。
  现在 `range` 显式下传，没传时按窗口长度 >26 小时判多日兜底。
- 汇总格 = 各通道当小时平均（`null` 不参与）；概览页「今天/昨天」的原单日覆盖热力图逻辑保持不变。
- 新增自检 `stats: 录像覆盖热力图`（7 行×24 列、旧→新、整小时 = 1、半小时 = 0.5、
  无录像 = 0、今天未到时段 = null、7 天与 30 天尾部 7 天逐格对齐、昨天仍走单日分支）。

## 2.1.8 — VAAPI 硬件转码真正可用（FFmpeg 8.1 + render 组权限 + 探测报错给真因）

「配置 → 转码设置」一直显示「硬件加速未启用（VAAPI 测试编码失败：Error parsing global options: Invalid argument）」。
查实是两层原因叠加，一起修：

- **换掉 2018 年的静态 FFmpeg 4.1**（`server/media/ffmpeg`）：
  - 旧构建内嵌 libva 是 2.1 一代，只找 `__vaDriverInit_1_0` 一类老入口，而本机 mesa 26.1.6 的
    radeonsi VA 驱动只导出 `__vaDriverInit_1_25`（/usr/trim 那份）/ `1_17`（/usr/lib 那份）→
    dlsym 失败 → `va_openDriver()` 失败 → 报 "No VA display found"。即使以 root 跑也起不来。
  - 换成 BtbN/FFmpeg-Builds 的 `ffmpeg-n8.1-latest-linux64-gpl`（n8.1.4，约 168 MB）。
    新版 VAAPI 走 implib：运行时 `dlopen("libva.so.2")`。飞牛系统 `/usr/lib/x86_64-linux-gnu/libva.so.2`
    是 2.17、缺 `vaMapBuffer2`，dlopen 成功后第一次调用就 abort；媒体服务目录那份是 2.25（符号齐全）。
    → `transcode.js` 新增 `ffmpegEnv()`：存在 `/usr/trim/lib/mediasrv/lib/libva.so.2` 就把
    `LD_LIBRARY_PATH` 前置，探测与正式转码的 spawn 都用它。
- **运行用户缺 render 组权限**：OneNVR 以 `nvr` 用户跑（不在 render 组），`open('/dev/dri/renderD128')`
  直接 EACCES —— 这也是一句 "No VA display found"。
  - `cmd/common.sh` 新增 `nvr_ensure_gpu_group()`：root 执行时把 `${TRIM_USERNAME:-nvr}` 加进
    render / video 组（幂等）；`install_callback`、`upgrade_callback`、`main start` 都调用。
    组变更对已运行的进程不生效，升级 / 重启应用后生效。
- **探测报错给真因**：`probeAccelerator` 原来取 stderr **最后一行**（"Error parsing global options: ..."，
  是 FFmpeg 的最外层包装），真因在**第一行**（"No VA display found for device: ..."）。改成取首行；
  另外先 `fs.accessSync` 查设备可读写，权限不足时直接提示「当前用户打不开 /dev/dri/renderD128
  （运行用户需加入 render 组）」，不再让人对着 FFmpeg 的包装话猜。
- `server/media/FFMPEG-NOTICE.txt` / `FFMPEG-LICENSE.txt` 同步为 FFmpeg 8.1 的版本、体积、来源与 GPLv3 文本。
- 实测：nvr 用户（uid 918 + render 组）用新 ffmpeg + `LD_LIBRARY_PATH=/usr/trim/lib/mediasrv/lib`
  跑「testsrc 720P → h264_vaapi → flv」编码成功；旧 ffmpeg 即使 root 也失败。

## 2.1.7 — 拉流僵死看门狗不再误判（字节计数归零 + 轮询卡顿）

现场 2026-12-18 00:23:50 / 00:24:00：ch01/ch02/ch03 三路同时报「拉流僵死」被强制重启，
随后 00:24:08 又全部「重连后已稳定推流」。查实是两个叠加的误判，不是相机真僵死：

- `media/rtsp-proxy.js` **修复（根因一）**：引擎 `bytesReceived` 是**会话级**计数 ——
  publisher（ffmpeg）一重连就归零（实测 61,265,871 → 0）。旧代码只认
  `bytes > lastBytes` 算「有数据」，归零后新会话永远超不过旧基线 → 永久判「无增长」，
  于是每次上游断流重连都被看门狗再补一刀。日志里的级联正是这样：
  00:23:50 重启 → 00:23:52 一次采样撞到旧会话的大数当基线 → 00:23:53 新会话归零
  → 00:24:00 判「8 秒无新数据」再重启一次。现在抽出纯函数 `trackBytes(j, s, now)`：
  计数变小即认定「推流会话重建」，按新会话重算基线并记一条日志，不再当成僵死。
- `media/rtsp-proxy.js` **修复（根因二）**：轮询 3 秒一次、僵死阈值却只有 5 秒 ——
  只要有一次 poll 卡顿或失败（事件循环忙、引擎 API 慢），`lastBytesAt` 就断更 6 秒，
  **三路会在同一秒被一起误判**（现场三条 WARN 时间戳完全一致就是这个特征）。
  改为：
  - `NO_DATA_MS` 5s → **10s**（阈值重新留出余量）；
  - 新增 `NO_GROWTH_POLLS = 2`：必须连续 2 次采样都看不到增长才算僵死；
  - 新增 `POLL_GAP_WARN_MS = 4500`：采样间隔超过 4.5s 时记一条
    「状态采样中断 X 秒」并清零计数，下次复发能直接看出是轮询侧还是引擎侧卡。
  - 僵死日志补上「连续 N 次采样无增长」，与上面的采样日志对得上。
- `test/selftest.js` 增 3 项（22 → 25 项）：计数归零按新会话重算不算僵死；
  真僵死（连续无增长 + 超过 10s）仍会强制重启；轮询卡顿 8 秒后不因单次无增长误判。

## 2.1.6 — 回放位置索引支持多轨 fMP4（回放不再退回引擎重封装）

- `media/recordingIndex.js` **修复（回放慢/停滞的根因之一）**：MediaMTX 写的是
  「1 视频 + 1 音频」双轨 fMP4，每个 moof 里有两个 traf（各一个 tfdt），而且
  **哪个 traf 在前在同一文件内还会交替**（实测 2026-12-17 的录像段）。旧实现按数组下标
  取 `tf[0]` 当视频时间轴：
  - 一半的 moof 拿到的是**音频**的 tfdt，却仍按视频 90000 换算 → ms 非单调 →
    `buildIndex` 判死返回 `null` → `/api/playback/file` 每次都回退引擎 `/get`
    重新封装（CPU 尖峰、换段/拖动要等整段被重推，实测 4.5 秒 TTFB + 画面停滞）。
  - 新增 `tracksOf` / `mainTrackOf`：从 `moov → trak` 的 `tkhd.track_ID` +
    `mdhd.timescale` + `hdlr` 拿轨道身份，主轨优先 `hdlr=vide`；
  - `tfdtOf` 每条 tfdt 带上所属轨道号（同 traf 里 `tfhd.track_ID`），不再靠顺序；
  - `buildIndex` 按主轨 `track_ID` 取每片时间戳算 ms；
  - `streamIndexed` 拼流时按 `track_ID` **各自归零**（落点分片里该轨 tfdt 作基准），
    `mdat` 一个字节不动；
  - `INDEX_VER` 2 → 3：旧侧车（缺 tid / 按旧口径建）自动失效重建；
  - `valid()` 增加 `tid` / `ver` 校验，坏侧车不会推给播放器。
- `api/playback.js` `mtxRawList` 失败冷却由固定 5 分钟改为**指数退避**（5 → 15 → 45 分钟
  …，上限 6 小时，成功清零）：实测 `GET 127.0.0.1:9997/v3/recordings/list` 47k 段要
  9.3 秒 / 2.6 MB 响应，必然超时，固定 5 分钟一撞就是每个 5 分钟白等 2.5 秒 + 引擎全扫一遍。
- `api/recordingIndex` 新增 `isProgressive(abs, st)`（有 moov 且无 moof），
  `api/playback.js` 认出存量「普通 mp4」后**跳过索引与引擎**直接 `serveFile` 本地直读：
  旧 wangluonvr 的文件不是 fMP4，引擎只会白扫一遍录像目录再报
  `no recording segments found`（实测每次 0.45 秒）。结构看不懂 / 可能还在写的文件
  仍走原回退链路。
- `test/selftest.js` 增 2 项（selftest 20 → 22 项）：合成双轨 fMP4（traf 顺序交替、
  音频轨 tfdt v0）→ 能建出索引、ms 单调、拼流后 mfhd 重编号 + tfdt 按轨归零
  （逐字节比对），并核对 `isProgressive` 对普通 mp4 / fMP4 的判别；
  侧车缓存与版本号失效重建。

## 2.1.5 — 旧 EasyNVR 录像迁移脚本 + 回放列表接口失败冷却

- `tools/migrate-easynvr-recordings.py` **新增**：把旧 EasyNVR 的录像目录 / 文件名原地改名成
  现行布局（`<chNN>/<YYYYMMDD>/` → `<chNN>/<YYYY-MM-DD>/`，
  `<YYYYMMDDHHMMSS>-<durMs>.mp4` → `<YYYY-MM-DD_HH-MM-SS-ffffff>_+0800.mp4`）。
  只做 rename（同盘 O(1)），不复制不转码；同名秒用 `-ffffff` 递增防重名；
  `YYYYMMDD_event/` 事件抓拍目录保持原样；输出 old→new 的 TSV 映射可人工核对 / 回滚；
  `--dry-run` 只打印不落盘；结尾核对属主（nvr 918:912）。
- `api/playback.js` **修复**：`loadSegments` 每次缓存过期（20 秒）都会调
  MediaMTX `/v3/recordings/list`，而该接口要全扫录像目录，录像攒到几万段后单次响应
  > 60 秒，4 秒超时每次打满 → 每次冷刷新白等 4 秒（`/api/playback/calendar` 实测 4.5s）。
  新增 `mtxRawList`：超时 / 失败后冷却 5 分钟直接跳过（回放走本地索引虚拟流，
  不依赖引擎），并把这次请求的超时收到 2.5 秒。本地文件 + 相邻段端点/学到码率仍能
  兜底时长，不影响回放与时间轴。
- `media/mediamtx.js`：`listRecordings(cfg, name, timeoutMs)` 新增可选超时参数（默认仍是 4 秒）。
- `segmentDuration` 一并走同一个冷却入口，避免裁剪时再踩一次 4 秒超时。
- `test/selftest.js` 增第 20 项：录像列表超时后冷却期内不重复请求的回归（selftest 19 → 20 项）。

## 2.1.4 — 复刻 ERM「备份」页 + 「概览」升「统计」

**两块改动**：① 顶栏「概况」更名「统计」，把 erm「概览」的页面结构与交互整套复刻进来并与
原有概览融合；② 配置备份在原有 tar.gz 本机快照之上，完整补上 erm「备份」的全部能力
（单 JSON 备份、定时、对象存储 S3、列表 / 恢复 / 删除 / 导出 / 导入）。

### ① 统计（原概况）

- `sys/stats.js` `computeOverview` 扩展（对齐 ERM stats 口径）：
  - `summary`：`online_str` / `idle_str` / `longest_str` / `longest_gap_str` / `online_pct`
    / `files` / `channels` / `missing_channels` …；
  - `channels`（逐通道同上）、`bars`（汇总柱）、`bars_by_channel`（分通道柱），
    单日=小时桶 / 多日=天桶；`heat`：单日 通道×小时、多日 天×小时（另附 `by_channel`）；
  - `single_day` / `day_labels` / `bucket_count` / `range_label` / `span_sec`；
  - `channelStats` 新增 `gapCount`（按 `floorMs` 计 ≥ 阈值的断流段数）。
- 前端 `paintOverview` 重写：KPI 格子（在线时长 / 闲置 / 在线率 / 录像文件 / 最长连续 /
  最长断流，带单位）；在线率柱状图（按通道 / 汇总切换）；覆盖热力图（单日 / 多日 + 切换）；
  通道对比横条；断流清单（分档筛选）。
- CSS 新增 `.mon-chart*` / `.mon-heat*` / `.mon-chanbar` / `.mon-kpi*` 等。
- `index.html` 顶栏「概况」→「统计」，面板标题「录像统计」。

### ② 配置备份（复刻 ERM 备份页）

- `util/s3.js` **新增**：零依赖 S3 客户端（纯 `http/https` + `crypto` 实现 AWS SigV4；
  HeadBucket / PutObject / GetObject / HeadObject / ListObjectsV2 / DeleteObject）。
- `sys/backup-json.js` **新增**：单 JSON 备份
  - `backup.cfg` 设置（`backup_enabled` / `backup_time` / `backup_weekdays` / `backup_keep` /
    `backup_target` local|s3|both / `backup_dir` / `backup_include_config` / `backup_extra_files`
    / `s3_*`），`writeCfg` 先读后合（留空的 `s3_secret_key` 不会被默认值抹掉）；
  - `runBackup`（manual/scheduled/pre-restore，本地 + S3、失败回退提醒、prune 保留份数）、
    `listBackups`（本地与 S3 合并去重）、`restore`（**恢复前自动 pre-restore 备份**、
    `backup.cfg` 走保护名单不回退）、`remove`、`exportText`、`importFile`、`s3Test`、
    `backupDue` / `nextBackupStr`；
  - 文件名校验 `onenvr-backup-YYYYMMDD-HHMMSS(-N)?.json`（防穿越）。
- `api/monitor.js` 新增 8 条路由：`GET|PUT /api/monitor/backup/settings`、`POST .../s3-test`、
  `POST .../now`、`GET .../list`、`GET .../export/:name`、`POST .../import`、
  `POST .../restore`、`DELETE .../:name`（原 tar.gz 的 `/api/monitor/backups*` 保留不动）。
- `sys/monitor.js` 心跳新增：`backupJson.backupDue()` → `runBackup(..., 'scheduled', ...)`。
- 前端 `enterBackupPanel` 重写：备份设置卡片（启用 / 落点 / 时间 / 星期 / 保留 / 含系统配置 /
  额外文件）、对象存储卡片（endpoint/region/bucket/prefix/AK/SK/path-style/SSL/keep）、
  备份记录列表（本机+S3 来源、原因、大小、时间；导出 / 恢复 / 删除）、**本机 tar.gz 快照保留**；
  工具栏：保存设置 / 测试对象存储 / 导入备份 / 立即备份。
- CSS 补 `.mon-field textarea`、`.wd-group` / `.wd-item`（星期横排勾选）。
- `README.md` 同步（文件清单、备份能力说明）。

## 2.1.3 — 版本号在界面上「一眼可见」

**现象**：找不到软件版本在哪；系统信息面板里只有「软件版本」一行小字，顶栏副标题是
`OneNVR · 主机名 · host`，也没有版本号。

**改动**（纯前端四处静态资源，无 API / 数据改动）：

- 顶栏副标题 → `OneNVR v2.1.3 · 主机名 · host`（`api.js` 的 `paintTopbar`），全站任意页面都能看到。
- 配置 → 系统信息：面板头部右上角新增版本徽标 `v2.1.3`（`#sysVer`，蓝色描边，与主机徽标并列），
  悬停提示「OneNVR 版本」；`renderSystemInfo()` 里随 `/api/system/info` 一起填充，读取中显示 `v—`。
- 面板内「软件版本 v2.1.3（自研内核）」一行保留不动。
- 新增 `.ver-badge` 样式（`styles.css`）。

## 2.1.2 — 修复录像计划「通道切不动」

**现象**：配置 → 录像计划，右上角「通道」下拉只有默认那一项生效——选别的通道，
界面瞬间弹回原来的通道，`schState` 一直显示「通道 01 · 大门口 已载入」；
从「录像状态 → 计划」按钮跳过来也永远落在第一路。

**根因**（`loadSchedulePage()` 的执行顺序）：

```js
renderSchChannelOptions();                       // ① 用 SCH.channelId（上一路）重建 <option>
var id = parseInt(sel.value, 10);                // ② 重建后 sel.value 已被打回旧通道
SCH.channelId = id;                              // ③ 于是永远载入旧通道
```

`innerHTML` 重建只认 option 上的 `selected` 属性，用户在 select 上的选择随之丢失。
switch 事件的处理器本身没问题，问题出在它调用的这个函数把值抹了。

**修法**

- `renderSchChannelOptions(activeId)` 显式接收要选中的通道，不再隐式读 `SCH.channelId`。
- `loadSchedulePage(wantId)` **先取值、后重建**：`wantId > 下拉当前值 > 上次载入的通道`，
  重建后再以 `sel.value` 为准。
- 「录像状态 → 计划」的跳转改为 `loadSchedulePage(id)`，不再靠先改 `sel.value`。
- **未保存修改确认框的取消/确定现在都正确**：原来先把下拉拨回原通道再去读下拉值，
  点「确定」载入的其实是原通道（等于白问）。现在取消=留在原通道且保留 dirty，
  确定=按用户选的那一路载入并清掉 dirty。
- 新增 `syncSchChannelOptions()`，挂在 `refreshChannelViews()` 里：通道增/删/改名后
  录像计划的下拉同步更新；**当前通道被删掉**时回落到第一路并重新载入（原来是死留在
  一个已经消失的通道上）；有未保存修改时不做静默切换。

**验证**（Chromium CDP，临时实例 + 3 路假通道，每路写不同的计划）：
通道 1/2/3 的格子数分别 168 / 6 / 70 —— 与写入的一一对应，说明切过去的确实是那一路的计划；
dirty 确认框「取消→留在 1 且仍 dirty」「确定→切到 2 且 dirty 清空」；
删除通道 2 后下拉回到 1 并提示「通道 01 · 大门口 已载入」；新增/改名后 option 列表与文字同步。

## 2.1.1 — 取消「简易 / 专业」模式开关，配置页始终按专业模式展开

**背景**：2.1.0 把监控与备份、巡检、网络、转码等整组塞进配置页后，默认的「简易模式」
只露出 5 个常用面板，新加的 3 组被藏起来，反而找不到；开关本身对单机自用也没有意义。
本版把开关拆掉，**配置页永远按专业模式渲染**（全部 4 组 11 个面板 + 全部字段），
不再有 localStorage 里的模式状态。

**改动**

- `index.html`：删掉侧栏顶部的 `#cfgMode` 分段开关；`#page-config` 去掉 `mode-simple` 类；
  树里 8 处 `adv-only` 标记一并去掉（简易模式没了，这些记号已无意义）。
- `app.js`：删掉 `CFG_MODE_KEY / cfgModeIsPro / applyCfgMode / setCfgMode / initCfgMode`
  五段逻辑与 `initCfgMode()` 调用；`activateConfigPanel()` 里「跳到高级组先自动切专业」
  的分支随之简化成直接 `click()`；`HELP_Q_SEL` 收敛为 `#page-playback .q-tip, #page-config .q-tip`。
- `cfg-mode.css` → **`help-tip.css`**：文件原先混着两件事（模式开关 + 问号图标浮层），
  开关删掉后只剩问号浮层，改名并重写选择器（原 `#page-config.mode-simple span.tip/hint`
  自动变问号的规则整段删除，其余 `#helpTip` 浮层、`.q-tip` 圆点、窄屏隐藏规则原样保留）。
- `mobile-portrait.css`：删掉 `#page-config .cfg-mode` 与两处 `.cm-btn`（竖屏下模式开关那一行没了，
  配置侧栏从两行回到单行）。

**行为差异（唯一可感知的）**：简化模式下被自动收成「?」图标的普通说明文字
（`span.tip` / `span.hint`，没显式标 `.q-tip` 的）恢复成正常文字直接显示；
显式标了 `.q-tip` 的仍显示为问号圆点、悬停出浮层，回放页行为不变。

## 2.1.0 — 导航整合：配置与备份归位，概况 / 日志升到顶栏

**背景**：2.0.0 并 erm 时为了不动 292 KB 的 `app.js`，把新能力挂在独立的「监控」页签里，
结果同一件事出现了两套入口：告警通知（旧单 Webhook 表单 / 多通道推送）写的是**同一份**
`settings['alert.cfg']`（`sys/notify.js` 里旧接口只写 `channels[0]`），互相覆盖；
导出配置（JSON，能一键恢复）与配置备份（tar.gz，只能留档）叫法含糊；
「导出日志」和监控的日志页是同一个文件的两种看法。本版只重排界面，**后端接口与库结构零改动**。

**顶栏 5 → 6**：实况 · 回放 · 配置 · 事件 · **概况** · **日志**
「监控」页签拆掉：概览 → 顶栏「概况」，日志 → 顶栏「日志」，
监控配置 / 备份 → 「配置」页的「监控与备份」组（专业模式可见）。

**整合了什么**

- **告警通知只有一处**：配置 → 告警通知（常显）改渲染多通道推送（钉钉加签 / 飞书 / 企业微信 /
  邮件 SMTP / 通用 Webhook + 9 项事件 + 限流 / 免打扰），旧的单 Webhook 表单退场。
  `PUT /api/alert/settings` 后端原样保留（老接口仍能跑），前端不再调用。
- **备份归一个面板**：配置 → 配置备份，上半是本机 tar.gz 快照（保留最近 20 份，可下载 / 删除），
  下半是完整配置 JSON 的导出 / 导入（`nvr.conf` + 通道 / 用户 / 录像计划 / 设置四张表），
  一页说明两者差别，不再各说各话。
- **日志只有一个入口**：顶栏「日志」页（200/500/1000/2000 行档位 + 导出 .log）；
  系统信息页脚的「导出配置 / 导入配置 / 导出日志」三个按钮移除。
- **巡检配置不再两层深**：录像巡检（断流阈值 / 巡检间隔 / 重推间隔 / 断流清单最小间隔 /
  motionSkip / 每日日报 + 立即巡检 + 立即推送日报）与源端巡检（独立面板，**新增独立保存按钮**，
  原来靠总「保存」一起提交）各占一个面板。

**代码改动（全在前端）**

- `public/index.html`：`#tabs` 6 个页签；`#cfgTree` 新增 `监控与备份` 组（`adv-only`）；
  `#panel-alert` 换成空容器，新增 `#panel-monitor` / `#panel-upstream` / `#panel-backup`；
  `#panel-system` 页脚去掉重复按钮；`#page-monitor` → `#page-overview` + `#page-logs`。
- `public/monitor.js`（703 → 830 行）：删掉子页签骨架 `skeleton()/paint()/S.sub`，
  改为 5 个出口 `enterOverview() / enterLogs() / enterPanel('monitor'|'upstream'|'alert'|'backup')`；
  面板箱体改用配置页的 `.cfg-head` / `.cf-card`，表单沿用 `mon-*`；15 秒定时刷新只作用于
  概况 / 日志两页；无权限时面板直接给「仅管理员可见」提示，不再抛 403 toast。
- `public/app.js`：`switchPage()` 增加 overview / logs 钩子；配置页侧栏点击统一转发
  `MON.enterPanel()`；`boot()` 的 hash 解析支持新页 + **旧 hash 重定向**；
  `exportConfig / restoreConfig` 挂到 `window.__nvrApp` 供备份面板复用；
  删掉旧单 Webhook 表单的 4 个函数与 7 个已不存在的 DOM 绑定。
- `public/monitor.css` / `styles.css`：`#page-overview,#page-logs` 容器规则、去掉 `.mon-tab*`、
  `.mon-field` 里的勾选框不再被 `width:100%` 拉宽、配置页内面板收边；
  ≤820px 顶栏 6 个页签改横向滑动（原来 5 个居中，6 个会挤掉右侧状态灯）。

**兼容**

| 旧链接 | 落点 |
|---|---|
| `#monitor` / `#monitor:overview` | 顶栏「概况」 |
| `#monitor:logs` | 顶栏「日志」 |
| `#monitor:config` | 配置 → 录像巡检（简易模式自动切专业） |
| `#monitor:backup` | 配置 → 配置备份 |

新 hash：`#overview`、`#logs`、`#config:monitor|upstream|alert|backup`。

**升级注意**：纯前端改动，不涉及数据库迁移与后端接口。回滚 = 装回 2.0.0 的 `.fpk`。

## 2.0.0 — 网络录像内核 + 录像监控（合并版）

**背景**：两套应用在同一个 NAS 上跑着同一件事的上下半场 —— `wangluonvr`（Node 内核，
7.5k 行后端 + 292 KB 前端 + 自带 ffmpeg/mediamtx）负责预览、录像、回放；`erm`
（Python）负责盯着录像、断流告警、每日日报、推送与统计图表。两套界面、两套配置、
两份数据库，装两次、升两次、重启两次。本版把 erm 的能力用 Node 重写进内核，
单进程单界面，配置与数据都在一个 `nvr.db` 里。

**合并的取舍**

- 以 `wangluonvr 1.0.6/1.0.7` 为骨架（含 1.0.7 的录像按天分目录、`util/reclayout.js`）。
- erm 的判定口径保留，**数据来源换了**：不再扫外部 EasyNVR 的录像目录推断在线状态，
  而是直接读自己的 `recordings` 索引表 —— 不扫盘、不被别人的目录结构绑死，
  升级完立刻能看到历史。
- erm 的 S3 备份没搬（备份只落本地 tar.gz），Python 那套自检页改由 `/api/health` 与监控页承担。

**新增 / 重写的模块**（`app/server/src/`）

- `sys/stats.js`（345 行）：在线率（相邻录像间隔 ≤ 5 分钟）、闲置、覆盖热力图
  （多日视图按通道分块，`heat.by_channel`，汇总格=同格取平均）、断流清单
  （固定 48 小时滚动窗，四档：≤10 分 / 10–30 分 / 30 分–1 小时 / >1 小时，左开右闭；
  整窗无录像的通道按「窗口起点 → 现在」报一条，从没录过的不报）。
- `sys/monitor.js`（476 行）：断流巡检 + 每日日报。判定：通道未启用 / `record_mode=off` 不判；
  事件录像（motion）默认也不判（`motionSkip`，画面静止不触发是正常行为）；
  「进断流推一条 → 同一条按 `alertRepeatMin` 重推 → 恢复补一条」；手动巡检只出结果、
  不动状态机也不推送。15 秒轮询下扫描互斥，避免同一条告警被并发推两次。
- `sys/upstream.js`（247 行）：源端巡检，`url` 留空 = 巡检自身（引擎在不在跑 / 通道在线数），
  填了 = 探外部 `/health`。五档：不可达 / 授权已过期 / 服务异常 / 授权临期（剩余天数可配）/ 正常；
  **deadline 单独判** —— 授权过期后 `/health` 仍返回 200、status 仍 ok，只盯 status 会漏掉最要命那一次。
  地址自动规整（粘整条页面地址也不会变成「返回的不是 JSON」的天书）。
- `sys/notify.js`（534 行）：多渠道推送 —— 钉钉（含加签）/ 飞书 / 企业微信 / 电子邮件（SMTP 直发）/
  通用 Webhook，可多通道并存；旧版单 Webhook 配置自动迁移为多通道；密钥留空表示「不改」；
  受免打扰时段与事件开关约束，被跳过时不推进 `lastPushAt`（下一轮再试，不吞告警）。
- `sys/backup.js`（140 行）：配置备份为 tar.gz（`backup.json` + `settings.json` + `channels.json`），
  生成 / 列表 / 下载 / 删除，文件名做路径穿越防护。
- `api/monitor.js`（246 行）：`/api/monitor/{overview,outages,config,scan,report,notify,notify/test,upstream/check,backups,backups/:name,logs}`；
  后台巡检有 `busy` 互斥（上一轮没跑完这轮直接跳过）；日志按**记录倒序**返回
  （行首时间戳切块 → 反转块序、块内顺序保持，异常栈不会被翻成上下颠倒）。
- 前端 `public/monitor.js`（704 行）+ `monitor.css`：新增「监控」页签，尽量不改 292 KB 的 `app.js`。

**打包**

- 仓库整理成 fnpack 规范结构：载荷放 `onenvr/app/{server,ui}`，包根放 `manifest` / `cmd` /
  `config` / `ICON.PNG` / `ICON_256.PNG`。manifest 升到 `2.0.0`，`desc` 重写。
- `build.sh` 六步：清垃圾 → 权限（保留 ffmpeg/mediamtx 可执行位）→ 二进制与 sha256 校验 →
  manifest 必填键 → config JSON → `node --test test/selftest.js` → `fnpack build --nosign`。
- ffmpeg / mediamtx 不入库（`.gitignore`），构建前从线上机拷，`build.sh` 校验 sha256。
- `test/selftest.js` 19 项（stats / notify / smtp 对话 / upstream 状态机 / monitor 巡检与日报 /
  tar 往返 / backup / cleanup）。

**修的问题**

- `GET /api/health` 直接 500：`media/transcode.js` 的 `probeAccelerator` 把 `spawnSync` 的
  `stderr` 当字符串用（`(r.stderr || '').trim()`，实际是 Buffer）→ `TypeError: trim is not a function`。
  有 `/dev/dri` 且 ffmpeg 存在的机器必现（health 里正好要报转码能力）。改成 `String(...)` 后实测
  `/api/health` 返回 `{"ok":true,"status":"ok","version":"2.0.0","engine":"running",...}`。

**兼容性**

- `recordings.file` 仍为相对 videoDir 的路径，旧录像行不需要迁移（`reclayout` 兼容扁平文件与日期子目录）。
- 监控配置与状态复用既有 `settings` 表（`monitor.cfg` / `monitor.state`），不新建表、只加不删。
- 前端 `index.html` 只加一个「监控」页签与 `#page-monitor` 容器，其余页面未动；
  `monitor.css` 类名全部带 `mn-` 前缀，不污染既有样式。
- 二进制统一打包（`fnpack build --nosign`，51 MB）：ffmpeg 68 MB + mediamtx 56 MB 压缩后计入。

## 安装

```bash
# 1) 拷到目标机（例：.6），2) 在该机上安装
sudo appcenter-cli install-fpk /path/to/onenvr.fpk --volume-id 1 --yes
```

⚠️ 与现有 `wangluonvr` **端口冲突（8080）**，装前先停用旧应用。数据目录不同
（`/vol1/@appdata/onenvr` vs `/vol1/@appdata/wangluonvr`），迁移跑
`app/server/tools/migrate-easynvr.js`（先 `node tools/migrate-easynvr.js` 预演，再 `--apply`），
安装过程不会自动迁移。
