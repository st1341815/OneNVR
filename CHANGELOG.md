# OneNVR 版本记录

> wangluonvr 1.0.0–1.0.7 的历史记录见 `../wangluonvr/CHANGELOG.md`（本应用的内核即由它合并而来）。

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
