# OneNVR · 网络录像 + 录像监控（合并版）

自有内核的网络录像应用（Node.js，零 npm 依赖，内置 `node:sqlite`）＋ 从
「EasyNVR 录像监控（erm）」迁入的录像监控能力，单个进程、单个界面、单个 fpk。

- 应用名：`onenvr`　版本：`2.1.7`（manifest）
- 后端：`app/server/src`（纯 Node ≥ 22.5，无需 npm install）
- 前端：`app/server/public`（无构建步骤，直接改）
- 运行时二进制：`app/server/media/{ffmpeg,mediamtx}`（**不入库**，见下）
- 打包清单：`onenvr/manifest`（fnOS 平铺 `key = value`，不能有 `[section]`）

## 目录

```
onenvr/                 ← fnpack 打包源目录（app/ 里的东西会落到 /var/apps/onenvr/target/）
  manifest              应用清单：版本、端口、依赖（nodejs_v22）、桌面入口
  ICON.PNG ICON_256.PNG 应用中心图标（64 / 256）
  cmd/                  install/upgrade/uninstall/config 生命周期脚本 + main（启停）
  config/privilege      运行身份 run-as=package，用户名 nvr
  config/resource       共享目录声明
  nvr.conf              默认配置模板
  app/ui/config         桌面入口（onenvr.Application → 8080）
  app/server/src/       后端
    index.js            入口：配置 → DB → 路由 → 引擎 → 录像计划 → 监控心跳
    api/monitor.js      监控接口（overview / outages / report / scan / upstream / notify / backups / logs / config）
    sys/stats.js        在线率、断流清单、覆盖热力图（按通道分块）
    sys/monitor.js      断流巡检 + 每日日报 + 去重状态机
    sys/upstream.js     源端巡检（外部 /health 或自身健康）
    sys/notify.js       多渠道推送：钉钉（加签）/ 飞书 / 企微 / SMTP / 通用 Webhook
    sys/backup.js       配置备份（tar.gz，本地目录落点）
    sys/backup-json.js  单 JSON 备份（定时 / 列表 / 恢复 pre-restore / 删除 / 导出 / 导入 / S3 落点）
    util/s3.js          零依赖 S3 客户端（AWS SigV4：Head/Put/Get/List/Delete）
  app/server/public/    前端；monitor.js + monitor.css 负责「统计」「日志」两页与配置页的巡检/推送/备份面板，其余仍在 app.js
test/selftest.js        node --test 自检（20 项）
build.sh                一键构建 .fpk
```

## 构建

```bash
bash build.sh          # 产物在 dist/onenvr.fpk
```

`build.sh` 有六步：清垃圾 → 校准权限（**保留 ffmpeg/mediamtx 的可执行位**）→
校验二进制与 mediamtx 的 sha256 → 校验 manifest 必填键 → 校验 config JSON →
跑 `test/selftest.js` → `fnpack build --nosign`（产物落在 cwd，脚本会挪进 `dist/`）。

### 运行时二进制不在库里

`ffmpeg`（≈65 MB）与 `mediamtx`（≈54 MB）被 `.gitignore` 排除，构建前需从线上机拷进来，
否则 build.sh 会直接报错退出：

```bash
cd onenvr/app/server/media
scp admin@10.0.0.1:/vol1/@appcenter/wangluonvr/server/media/ffmpeg .
scp admin@10.0.0.1:/vol1/@appcenter/wangluonvr/server/media/mediamtx .
chmod 755 ffmpeg mediamtx
sha256sum -c mediamtx.sha256      # bfa372a1... 必须匹配
```

### fnpack 踩过的坑（改包结构时别再犯）

- `app/` 才是载荷目录：`ui/`、`server/` 必须放在 `app/` 下，放包根 fnpack 会报
  `Compress app.tgz file error : lstat .../bin: no such file or directory`（错误信息完全没提目录结构，别被带偏）。
- 包根必须有 `ICON.PNG`(64×64) 与 `ICON_256.PNG`(256×256)，缺了报 `Required file ICON.PNG is missing`。
- `app/ui/config` 里桌面入口的 key 必须等于 manifest 的 `appname`（`onenvr.Application`）。
- 本机没配开发者证书时用 `--nosign`（本仓库默认），产物仅本地调试用。
- 产物输出到**当前工作目录**，不是 `-d` 指定的目录。

## 安装

```bash
# 装到飞牛（目标机）
sudo appcenter-cli install-fpk dist/onenvr.fpk --volume-id 1 --yes
```

⚠️ **与现有 `wangluonvr` 抢 8080**：onenvr 是 wangluonvr 的合并升级版，同机同时装两个时
必须先在应用中心停用/卸载旧的，再装新的（否则端口冲突起不来）。

## 监控口径（与 erm 对齐的地方 & 故意改的地方）

- 数据来源换成 **自己的 `recordings` 索引表**（`scheduler.indexRecordings` 写的），不再扫
  外部 EasyNVR 目录 —— 不扫盘、不被目录结构绑死，升级完历史数据立刻可用。
- 不判的通道：未启用 / `record_mode = off`；事件录像（`motion`）默认也不判
  （画面静止不触发是正常行为，判了天天误报），开关 `motionSkip`。
- 断流告警进入推一条、同一条按 `alertRepeatMin` 重推、恢复补一条；「立即巡检」只出结果，
  **不动状态机也不推送**。
- 推送走 `notify.push(event, ...)`，受免打扰时段与事件开关约束；被跳过时不推进 `lastPushAt`，
  下一轮会再试。
- 日报、源端巡检（`url` 留空 = 巡检自己的引擎/通道健康，填了 = 探外部 `/health` 并单判授权到期）。
- 备份两条腿：`sys/backup.js` 的 tar.gz 本机快照留档（原有）；`sys/backup-json.js` 的
  **单 JSON 备份**（对齐 erm：设置 / 每日定时 / 列表 / 恢复（先自动 pre-restore）/ 删除 /
  导出 / 导入 / 保留份数，落点可选本机目录、对象存储（S3）或两者）。恢复时 `backup.cfg`
  属保护名单不回退。
- 日志接口按**记录倒序**返回（行首时间戳切块 → 反转块序、块内顺序保持），老接口 `order=asc` 仍可取原文。

## 旧 EasyNVR 录像迁移

OneNVR 认现行布局 `<videoDir>/<chNN>/<YYYY-MM-DD>/<YYYY-MM-DD_HH-MM-SS-ffffff>_+0800.mp4`；
旧 EasyNVR 是 `<videoDir>/<chNN>/<YYYYMMDD>/<YYYYMMDDHHMMSS>-<durationMs>.mp4`。
`tools/migrate-easynvr-recordings.py` 原地改名（同一文件系统 rename，O(1)，不复制不转码）：

```bash
python3 tools/migrate-easynvr-recordings.py \
  --video-dir /vol3/1000/NVR/OneNVR \
  --log easynvr-rename-map.tsv \
  [--dry-run]        # 先看清单，不落盘
```

- 目录 `YYYYMMDD/` → `YYYY-MM-DD/`；同日已存在时逐个文件并入，不覆盖。
- 文件名 `YYYYMMDDHHMMSS-<ms>.mp4` → `YYYY-MM-DD_HH-MM-SS-<ffffff>_+0800.mp4`
  （同秒多段依次 `000000`、`000001`…，起始时刻按秒解析）。
- `YYYYMMDD_event/`（事件抓拍 jpg）保持原样，OneNVR 不展示抓拍。
- 输出 `old\tnew` 的 TSV 映射，可按它反向 rename 回滚。
- 属主须为 `nvr`（918:912）且可读，脚本结尾会核对。

## 自测

```bash
node --test --test-reporter=tap test/selftest.js
```

覆盖 20 项：stats（区间合并 / rangeBounds 四档 / 今日 KPI / 断流清单 48h 滚动窗 / 分档边界左开右闭）、
notify（平台识别与请求体、旧单 Webhook 迁移为多通道、多通道推送与留空密钥保持）、
smtp（RFC 2047 主题 + base64 正文、与假服务器走完 EHLO/AUTH/MAIL/RCPT/DATA/QUIT）、
upstream（deadline 单独判、地址规整、状态机含「手动不动状态」）、
monitor（配置校验、断流首推→沉默→重推→恢复、每日日报到期与手动发）、tar（往返）、
backup（生成/列表/读取/删除，含文件名防穿越）、
playback（MediaMTX 录像列表超时后的 5 分钟冷却）、cleanup。
