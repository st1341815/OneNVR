# OneNVR · 网络录像 + 录像监控（合并版）

飞牛 fnOS 上的自托管网络录像（NVR）应用：**一个进程、一个界面、一个 `.fpk`**。

自研 NVR 内核（Node.js ≥ 22.5，零 npm 依赖，内置 `node:sqlite`）＋ 从
「EasyNVR-RecordAlert（erm）」迁入的录像监控能力（断流巡检 / 每日日报 / 源端巡检 / 多渠道推送 / 配置备份）。

- 应用名：`onenvr`　版本：`2.1.29`　开发者：**uncle13**（<https://github.com/st1341815/OneNVR>）
- 后端：`onenvr/app/server/src`（纯 Node，无 `npm install`）
- 前端：`onenvr/app/server/public`（无构建步骤，直接改）
- 运行时二进制：`onenvr/app/server/media/{ffmpeg,mediamtx}`（**不进仓库**，见下）
- 打包清单：`onenvr/manifest`（fnOS 平铺 `key = value`，不能有 `[section]`）

## 特性

**录像**

- 接入海康 / 大华 / 宇视 / TP-Link / Reolink 等品牌网络摄像机（RTSP / ONVIF），
  局域网自动发现（网段扫描 / ONVIF 探测）、摄像机 IP 漂移自动跟随（IP follow）。
- 7×24 定时录像与移动侦测事件录像，分段落盘 + `recordings` 索引表，
  存储配额 / 保留天数 / 写满策略（覆盖或停录）可配。
- **宠物检测**：通道打开后 1 fps 抽帧跑 YOLOv8n（COCO 的 cat / dog 两类），
  画面里出现猫或狗就记一条「宠物检测」事件并复用事件录像 —— 只回答「有没有」，
  不做次数/时长统计（阈值 0.25 放得很松，宁多录不漏录）。
- 多画面实时预览（WebRTC/HLS，低延迟，内嵌播放器）、多路同屏时间轴回放、
  按时间裁剪导出（录制片段直出 MP4）。
- **录像归档**：封口的分段后台拷到局域网挂载目录（SMB/NFS），本地只留热缓冲
  （本地缓冲上限 GB）；归档后的段**照常回放、时间轴裁剪、导出**（按需从归档流式读）；
  归档保留天数到期自动清、连续失败 / 积压 / 缺失走「归档告警」。
- H.265 → H.264 转码（可选 VAAPI 硬解，无硬解时 x264 软转）、RTSP 代理多路复用。
- 录像覆盖热力图（近 7 天 / 近 30 天，日期 × 小时粒度）、在线时长 / 在线率统计。

**监控与运维**

- **断流巡检**：按「最后一段录像结束到现在的空洞」判断（不扫盘、不被目录结构绑死）；
  进入断流推一条、同一条按间隔重推、恢复补一条。事件录像（motion）默认只记账不推送。
- **录像日报**：每天按设定时间把昨天的录像统计推到指定通道；**推送内容可勾选**
  （总体概览 / 各通道明细 / 异常通道 / 无录像通道 / 存储余量），支持预览。
- **源端巡检**：探测自身或外部 `/health`，授权到期单独判、按等级重推。
- **多渠道推送**：钉钉（含加签）/ 飞书 / 企业微信 / 邮件 SMTP / 通用 Webhook，
  可多条并存；支持免打扰时段、全局限流、按事件类型开关。
- **配置备份**：单 JSON 备份（定时 / 列表 / 恢复前自动快照 / 导入导出），
  落点可选本机目录、S3 兼容对象存储或两者；含通道表全部列与摄像机凭据密钥（可选）。
- **运行日志**：按记录块倒序查看 + 导出。

## 安装

从 [Releases](../../releases) 下载 `OneNVR-<版本>.fpk`，在飞牛应用中心安装，或在目标机：

```bash
sudo appcenter-cli install-fpk OneNVR-2.1.19.fpk -v 1
```

安装后打开 `http://<NAS 地址>:8080`（默认端口 8080，HTTPS 8443、RTSP 8554）。

> **实况延迟**：2.1.28 起实况优先走 **WebRTC（WHEP）**，延迟 0.3~1 秒（原来是 HLS 的 3~5 秒）。
> 握手走 8080 的 `/webrtc/*` 反代，媒体走 **UDP 8189** 直连 —— 这个端口要在 NAS 防火墙上放行，
> 且浏览器必须在**同一局域网**内（跨公网/域名访问会自动回退 HLS）。
> 浏览器解不了该路编码（如 Firefox / 旧版 Chrome 收 H.265）或 ICE 连不上时，前端也会自动回退 HLS。
> 想强制对比：地址栏加 `?rtc=0` 只用 HLS、`?rtc=1` 强试 WebRTC；要整体关掉 WebRTC 设环境变量 `NVR_WEBRTC=0`
> （或 `nvr.conf` 里 `webrtc=false`），UDP 端口就不用开了。

> `onenvr` 与旧 `wangluonvr` 共用 8080 端口，同机同时装两个需先停用旧的。

## 构建

```bash
bash build.sh          # 产物 dist/onenvr.fpk → 归档到 NVR_APK_ARCHIVE/OneNVR-<版本>.fpk
```

`build.sh` 分六步：清垃圾 → 校准权限（**保留 `ffmpeg` / `mediamtx` 的可执行位**）→
校验二进制与 `mediamtx.sha256` → 校验 `manifest` 必填键 → 校验 config JSON →
跑 `test/selftest.js` → `fnpack build --nosign`（产物落在 cwd，脚本会挪进 `dist/`）→
**归档**（`dist/*.fpk` 移到 `NVR_APK_ARCHIVE`，本机默认 `/vol2/1000/Works/apkfpk`、
命名 `OneNVR-<manifest 版本>.fpk`；设 `NVR_APK_ARCHIVE=0` 关闭，目录不可写则留在 `dist/`）。

### 运行时二进制不进仓库

`ffmpeg`（≈65 MB）与 `mediamtx`（≈54 MB）被 `.gitignore` 排除，**Release 里的 fpk 已内置**；
自己从源码构建时需先把两者放进 `onenvr/app/server/media/`：

- `mediamtx`：任意官方发布版，需与 `onenvr/app/server/media/mediamtx.sha256` 校验一致；
- `ffmpeg`：静态构建（含 libx264 / libva，非静态可直接用）。

```bash
cd onenvr/app/server/media
chmod 755 ffmpeg mediamtx
sha256sum -c mediamtx.sha256   # 必须匹配
```

### 宠物检测依赖（同样不进仓库）

`node_modules/onnxruntime-node`（裁剪版 ≈47 MB，只留 linux/x64 三个文件，**没有** 271 MB 的 CUDA 库）
与 `models/yolov8n.onnx`（≈13 MB）也被 `.gitignore` 排除。一条命令备齐：

```bash
bash tools/prepare-pet.sh    # npm 拉 onnxruntime-node → 裁剪 → 下模型
```

缺这两个也能构建、能录像 —— 只是宠物检测功能不可用（`build.sh` 会打一条 ⚠ 提示）。

### fnpack 踩过的坑（改包结构时别再犯）

- `app/` 才是载荷目录：`ui/`、`server/` 必须放在 `app/` 下，放包根 fnpack 会报
  `Compress app.tgz file error : lstat .../bin: no such file or directory`。
- 包根必须有 `ICON.PNG`(64×64) 与 `ICON_256.PNG`(256×256)。
- `app/ui/config` 里桌面入口的 key 必须等于 manifest 的 `appname`（`onenvr.Application`）。
- 本机没配开发者证书时用 `--nosign`（本仓库默认）。
- 产物输出到**当前工作目录**，不是 `-d` 指定的目录。

## 目录

```
onenvr/                  ← fnpack 打包源目录
  manifest               应用清单（版本、端口、依赖、桌面入口）
  ICON.PNG ICON_256.PNG  应用图标
  cmd/                   install / upgrade / uninstall / config 生命周期脚本 + main（启停）
  config/                privilege（运行身份 run-as=package，用户名 nvr）、resource
  nvr.conf               默认配置模板
  app/ui/config          桌面入口
  app/server/src/
    index.js             入口：配置 → DB → 路由 → 引擎 → 录像计划 → 监控心跳
    db.js                迁移 + SQLite（node:sqlite）
    scheduler.js         录像计划、索引、保留策略
    net/                 网段发现、ONVIF、RTSP 探测、IP 跟随
    media/               MediaMTX 控制、RTSP 代理、转码、HLS 代理、WebRTC(WHEP) 代理、录像索引、motion
    api/                 auth / channels / live / playback / transcode / events /
                         record-status / monitor / system
    sys/                 monitor（巡检 + 日报）/ stats / notify / upstream /
                         backup / backup-json / backup-scope / settings / alerts / fnos
    util/                http、log、smtp、s3（SigV4）、tar、secret、recovery、tls、jwt …
  app/server/public/     前端（index.html + app.js + monitor.js + CSS，无构建）
  app/server/tools/      init-admin.js、migrate-easynvr.js
test/selftest.js         node --test 自检（43 项）
tools/                   旧 EasyNVR 录像迁移脚本（python3）
build.sh                 一键构建 .fpk
```

## 自测

```bash
node --test test/selftest.js
```

43 项覆盖：stats（区间合并 / 四档区间 / KPI / 断流清单 48h 滚动窗 / 分档边界 / **断流清单不看录像模式** / 热力图）、
notify（平台识别与请求体、旧单 Webhook 迁移、多通道推送、留空密钥保持）、
smtp（RFC 2047 主题 + base64 正文、与假服务器完整对话）、
upstream（deadline 单独判、地址规整、状态机）、
monitor（配置校验、断流首推→沉默→重推→恢复、每日日报、**日报内容项按勾选生成**）、
tar（往返）、backup（生成 / 列表 / 读取 / 删除，含防穿越）、
backup-json（恢复保留新增列、保护 `backup.*`、`cred.key` 随备份）、
playback（MediaMTX 超时冷却 / 事件段按 motion_spans 打标）、
scheduler（事件时段常开预录 / 空白预录段自动删）、recordingIndex（多轨 fMP4 索引 / 侧车缓存）、
motion（变化像素占比阈值 / 15 帧确认 / 事件时间回溯 / 分数走 av_log 不被缓冲）、
rtsp-proxy（僵死看门狗）、logs（倒序切块）、
ui（录像日报只在「配置 · 录像巡检」一处配置的静态检查）。

## 监控口径

- 数据来源是**自己的 `recordings` 索引表**（`scheduler.indexRecordings` 写入），不扫外部目录。
- 断流清单口径：**所有录像模式都记账**（含 `motion`）——断流就是「这段时间没有录像文件」；
  只有未启用 / `record_mode = off` 的通道不参与。`motion` 通道天然有很多空档，嫌噪声就把
  「断流清单最小间隔」（`outageFloorMin`）调大。
- 断流**告警**（推送）口径：`monitor.cfg.motionSkip` 默认 true，即 `motion` 通道只进清单、
  不推断流告警（阈值 30 分钟对事件录像必然误报）；需要也告警就把它关掉。
- 断流告警进入推一条、同一条按 `alertRepeatMin` 重推、恢复补一条；
  「立即巡检」只出结果，**不动状态机也不推送**。
- 推送走 `notify.push(event, ...)`，受免打扰时段与事件开关约束；被跳过时不推进 `lastPushAt`。
- 日报、源端巡检（`url` 留空 = 巡检自己，填了 = 探外部 `/health` 并单独判授权到期）。
- 备份两条腿：本机 tar.gz 快照；单 JSON 备份（定时 / 恢复前自动快照 / 导入导出 / S3）。
  恢复时 `backup.cfg`、`backup.state` 属保护名单，不被旧快照回退。
- 日志接口按记录块倒序返回（行首时间戳切块 → 反转块序，块内顺序保持）。

## 旧 EasyNVR 录像迁移

OneNVR 的录像布局是 `<videoDir>/<chNN>/<YYYY-MM-DD>/<YYYY-MM-DD_HH-MM-SS-ffffff>_+0800.mp4`，
旧 EasyNVR 是 `<videoDir>/<chNN>/<YYYYMMDD>/<YYYYMMDDHHMMSS>-<durationMs>.mp4`。
`tools/migrate-easynvr-recordings.py` 原地改名（同一文件系统 rename，O(1)，不复制不转码）：

```bash
python3 tools/migrate-easynvr-recordings.py \
  --video-dir /vol3/1000/NVR/OneNVR \
  --log easynvr-rename-map.tsv \
  [--dry-run]
```

输出 `old<TAB>new` 的 TSV 映射，可按它反向 rename 回滚。

## 版本记录

见 [CHANGELOG.md](CHANGELOG.md)。
