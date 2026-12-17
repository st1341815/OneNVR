# OneNVR 2.1 导航整合方案：「配置」页 ×「监控」页合并

> 状态：**已确认并在 2.1.0 实施**（1-3 选 A，4-5 选 B：顶栏 = 实况·回放·配置·事件·概况·日志；
> 旧单 Webhook 表单退场只留多通道；备份快照与 JSON 导出/导入同放「配置备份」一页；
> 「监控与备份」组只在专业模式显示；「日志」页签对所有人可见、非管理员进去给提示）
> 目标：把「监控」页签拆解——「概览 / 日志」升到顶栏，「配置 / 备份」并进「配置」页，消除重复入口。
> 范围：纯前端（index.html / app.js / monitor.js / CSS），**不需要改后端接口，无 DB 迁移**。

---

## 1. 现状事实（核对自源码 v2.0.0）

**顶栏 `#tabs`**（`index.html:110-116`）：`实况 live` · `回放 playback` · `配置 config` · `事件 events` · `监控 monitor`
**页面容器**：`#page-live / #page-playback / #page-events / #page-config / #page-monitor`（最后一个是空壳，由 `monitor.js` 填）

**配置页 `#page-config`**：左树 `#cfgTree` 三组 9 面板 + 右上角「简易 / 专业」模式开关 `#cfgMode`

| 组 | 面板 |
|---|---|
| 设备 | `channels` 通道管理 · `recordstatus` 录像状态 · `schedule` 录像计划 |
| 存储与通知 | `storage` 存储管理 · `alert` 告警通知（**单 Webhook 表单**，`/api/alert/settings`）|
| 高级设置（`adv-only`，仅专业模式）| `network` · `transcode` · `users` · `system`（页脚：导出配置 / 导入配置 / 导出日志 / 如何重启）|

**监控页 `#page-monitor`**（`monitor.js`，704 行，自带 4 个子 tab `S.sub`）

| 子 tab | 内容 | 接口 | 权限 |
|---|---|---|---|
| `overview` 概览 | KPI 6 项 + 通道对比表 + 断流清单（档位筛选）+ 时段分段 | `GET /api/monitor/overview` `GET /api/monitor/outages` | 任意登录用户（按 `channel_scope` 过滤）|
| `config` 配置 | ①录像巡检阈值/日报 ②源端巡检 ③**推送通道**（多通道 5 类型）| `GET/PUT /api/monitor/config`、`POST /api/monitor/{scan,report,upstream/check}`、`GET/PUT /api/monitor/notify`、`POST /api/monitor/notify/test` | config GET：admin+operator；PUT：admin；notify 全部：admin |
| `backup` 备份 | 服务端 tar.gz 快照列表 / 立即备份 / 下载 / 删除 | `GET/POST/DELETE /api/monitor/backups(/:name)` | admin |
| `logs` 日志 | 行数分段 200/500/1000/2000 + 倒序 `<pre>` | `GET /api/monitor/logs?lines=` | admin |

---

## 2. 盘出的 5 个冲突点（这次要解决的）

1. **通知双入口，同源互相覆盖**：`panel-alert`（`/api/alert/settings`，单 Webhook，事件只有 4 项）与监控 `config` 里的「推送通道」（`/api/monitor/notify`，5 种通道类型 + 邮件 + 免打扰 + 9 项事件）写的是**同一份** `settings['alert.cfg']`——`sys/notify.js:205` 明确写着「旧接口写 `channels[0]`」。用户在任一页保存，另一页看到的是被覆盖/被改形的结果。
2. **备份双入口，命名打架**：`panel-system` 页脚「导出配置 / 导入配置」（JSON，含 channels+users+schedules+settings+nvr.conf，可一键 `restore`）vs 监控「备份」（服务端 tar.gz 落盘，含 settings+channels+nvr.conf，不能一键恢复）。而 tar.gz 页面自己都写着「恢复配置请用『配置 → 导入配置』」。
3. **日志双入口**：监控「日志」子页（看，`/api/monitor/logs`）vs 系统信息页脚「导出日志」（下载，`/api/system/logs?lines=2000`）——同一份文件两个按钮。
4. **巡检配置藏太深**：阈值 / 日报 / 源端巡检要「监控 → 配置」两层才够得着，运维直觉是去「配置」页找。
5. **「监控」这个 tab 名与「配置」语义重叠**，且「监控」里的「配置」子 tab 与顶级「配置」页同名，指向完全不同。

---

## 3. 目标信息架构

### 3.1 顶栏 6 个页签（推荐顺序）

```
实况 · 回放 · 配置 · 事件 · 概况 · 日志
```
- 前四项位置不动（肌肉记忆不变），「监控」原位换出「概况」+ 末尾新增「日志」。
- 备选顺序：`实况 · 回放 · 事件 · 概况 · 配置 · 日志`（把运维三件归拢到右侧）。

### 3.2 新页面容器

| 容器 | 内容 | 来源 |
|---|---|---|
| `#page-overview` **新** | 时段分段（今天/昨天/近7天/近30天）· KPI · 通道对比 · 断流清单（档位筛选） | 原 `overview` 子 tab 整段 |
| `#page-logs` **新** | 行数分段 + 倒序日志 + 「导出 .log」 | 原 `logs` 子 tab + `#btnSysLogs` 逻辑 |
| `#page-monitor` | **删除**（旧链接由 hash 重定向兜底） | — |

### 3.3 配置页侧栏（4 组 12 面板）

```
设备
  通道管理 channels          （不变）
  录像状态 recordstatus      （不变）
  录像计划 schedule          （不变）
存储与通知
  存储管理 storage           （不变）
  告警通知 alert             ★ 换掉旧单 Webhook 表单 → 复用「推送通道」（多通道）
监控与备份           ★ 新组（常显，非 adv-only）
  录像巡检 monitor           ★ 原「录像监控」卡片：启用/阈值/巡检间隔/重推间隔/断流最小间隔/motionSkip + 日报 + 立即巡检 + 立即推日报
  源端巡检 upstream          ★ 原「源端巡检」卡片 + 保存 + 立即巡检源端
  配置备份 backup            ★ 原 tar.gz 快照区 + 原「导出配置 / 导入配置」JSON 区（一页两块，各标用途）
高级设置（adv-only，仅专业模式）
  网络配置 network / 转码设置 transcode / 用户管理 users / 系统信息 system（页脚只剩「如何重启应用」）
```

### 3.4 功能归属映射表

| 原入口 | 新归属 | 接口（不变） | 说明 |
|---|---|---|---|
| 监控→概览 | 顶栏 **概况** `#page-overview` | `/api/monitor/overview`、`/outages` | 逻辑照搬；自动刷新定时器保留 |
| 监控→日志 | 顶栏 **日志** `#page-logs` | `/api/monitor/logs` | + 导出按钮（用当前行数）|
| 系统信息→导出日志 | 同上（移除原位置）| `/api/system/logs`（可选换成 `/api/monitor/logs` 同源）| 去重 |
| 监控→配置·录像监控 | 配置→**录像巡检** `#panel-monitor` | `GET/PUT /api/monitor/config`、`POST /scan`、`POST /report` | 只提交本卡片字段（后端 `validate()` 是 patch 语义）|
| 监控→配置·源端巡检 | 配置→**源端巡检** `#panel-upstream` | `GET/PUT /api/monitor/config`、`POST /upstream/check` | **新增独立保存按钮**（原来靠总「保存」一起提交）|
| 监控→配置·推送通道 | 配置→**告警通知** `#panel-alert` | `/api/monitor/notify`(+`/test`) | 旧 `/api/alert/settings` 表单退出 UI，接口保留兼容 |
| 监控→备份 | 配置→**配置备份** `#panel-backup` | `/api/monitor/backups*` | 原样 + 说明文案修正 |
| 系统信息→导出/导入配置 | 配置→**配置备份** 下半块 | `GET /api/system/backup`、`POST /api/system/restore` | 按钮 id 不变，只换宿主 |
| 系统信息→如何重启 | 留在 system 页脚 | — | 不动 |

**两个备份的区别要在页面上说清**（同一面板上下两块）：

| | 本机快照（tar.gz）| 完整配置导出（JSON）|
|---|---|---|
| 落点 | 服务端 `dataDir/backups/`，保留最近 20 份 | 浏览器下载 / 选择文件上传 |
| 内容 | `settings` + `channels` + `nvr.conf` | `channels` + `users` + `schedules` + `settings` + `nvr.conf` |
| 能否恢复 | ✗（手工换数据目录）| ✓ 一键覆盖恢复（`/api/system/restore`）|
| 用途 | 定期留档、出事回溯 | 跨机迁移、误操作回滚 |

---

## 4. 代码改动清单（文件 → 符号）

### 4.1 `public/index.html`
| 位置 | 动作 |
|---|---|
| 110-116 `#tabs` | 删 `data-page="monitor"`，加 `data-page="overview"`（概况）与 `data-page="logs"`（日志）|
| 424-452 `#cfgTree` | 「存储与通知」后插入新组 `监控与备份`（`monitor` / `upstream` / `backup` 三项，**不加 `adv-only`**）|
| 新增 3 个 `<section class="cfg-panel">` | `#panel-monitor`、`#panel-upstream`、`#panel-backup`（静态骨架尽量少放，内容由 JS 填）|
| 913-1003 `#panel-alert` | 表单体整体替换为多通道容器 `#panel-alert`（由 JS 渲染）|
| 1065-1073 `#panel-system` 页脚 | 移除 `#btnConfigBackup` `#btnConfigRestore` `#fileConfigRestore` `#btnSysLogs`，保留 `#btnRestart` |
| 1081-1082 `#page-monitor` | 替换为 `#page-overview` + `#page-logs` 两个空 `<section class="page">` |
| 1097-1102 `<script>` | **不变**（继续只加载 `monitor.js`，不新增文件）|

### 4.2 `public/app.js`
| 符号（行）| 动作 |
|---|---|
| `switchPage(name)`（296）| 末尾追加钩子：`overview → MON.enterOverview()`、`logs → MON.enterLogs()`；`config` 面板进入时的懒加载沿用 `initConfig` |
| `initConfig()`（5782）| `li` 点击分支增加 `monitor / upstream / backup / alert` 四个 `data-panel` → 调 `MON.enterPanel(name)`；`#btnConfigBackup`/`#btnConfigRestore`/`#fileConfigRestore` 绑定**原样保留**（元素只是换了父容器）|
| `exportSysLogs()`（5085）| 移到日志页（或改为接受行数参数，由 `#page-logs` 的导出按钮调用）|
| `boot()` 的 hash 解析（6238）| 见 §5 重定向表；新增 `overview` / `logs` 识别 |
| 权限门禁（新增，约 20 行）| `applyRoleVis()`：`NVR.user.role` 非 admin → 隐藏「日志」tab、侧栏 `alert`/`backup`；非 admin/operator → 隐藏 `monitor`/`upstream`。当前选中项被隐藏时降级到第一个可见项 |

### 4.3 `public/monitor.js`（重构成「一文件五出口」）
| 现函数 | 改后 |
|---|---|
| `skeleton()` / `paint()` / `S.sub` | **删**（不再有子 tab 骨架）|
| `renderOverview(body)` | `renderOverview()` → 填 `#page-overview`；内部 id `#monRange/#monOv/#monOut/#monOvMeta` 不变 |
| `renderConfig(body)` | 拆 `renderMonitorPanel()`（`#panel-monitor`）与 `renderUpstreamPanel()`（`#panel-upstream`）；`bindConfigEvents()` 拆出 `monSaveCfg` 与新的 `upSave`；`monScanNow/monReportNow/upCheckNow` 保留 |
| `renderConfig` 里的「推送通道」卡片 | 抽成 `renderNotifyPanel()` → `#panel-alert`；`paintChannelRows/readChannelRows/saveChannels/paintChannelRowsFromRows` 与 `nf*` 绑定原样搬过去 |
| `renderBackup(body)` | `renderBackupPanel()` → `#panel-backup`（快照表 + JSON 导出/导入两块）|
| `renderLogs(body)` | `renderLogsPage()` → `#page-logs`（加导出按钮）|
| `refresh(force)` | 按「哪个容器 active」刷新：`#page-overview.active` → 概览；`#page-logs.active` → 日志；备份面板打开时读一次 |
| `enter()` / `init()` | 拆成 `enterOverview()` / `enterLogs()` / `enterPanel(name)`；**删掉**「监听 `#tabs` 点击」与 `location.hash === '#monitor'` 两段借用式挂载（改由 app.js 主动调用，必须与 4.2 同批提交）|
| 定时器（`init()` 里 15s）| 判断条件从 `host.classList.contains('active')` 改为 `#page-overview.active || #page-logs.active` |
| 导出对象 | `window.MON = { enterOverview, enterLogs, enterPanel, refresh, state }` |

### 4.4 CSS
| 文件 | 改动 |
|---|---|
| `monitor.css:3` | `#page-monitor{...}` → `#page-overview, #page-logs{...}`（`flex-direction:column;overflow:auto;background:var(--bg)`）|
| 新增 | 配置页内 `.mon-card` 融入 cfg 体系：`#page-config .mon-card{background:transparent;border:0;padding:0}` + `.cfg-panel .mon-form` 间距微调（表单内部 `.mon-form/.mon-field` 样式不动）|
| 注意 | `cfg-mode.css:49` 简易模式下 `span.tip/hint`（无 id）会被隐藏 → 新面板里的说明文字如需简易模式可见，要带 `id` 或加 `.q-tip` 白名单 |
| 顶栏 6 个 tab | `mobile-portrait.css:92`（12px/36px/padding 10）与 `styles.css:1445` 需实测 375px 宽是否溢出；必要时给 `#tabs` 加 `overflow-x:auto` |

---

## 5. 兼容与迁移

**旧 hash → 新落点**（`boot()` 里做一张映射表，命中后改写 `location.hash.replaceState` 再走新逻辑）

| 旧链接 | 新落点 |
|---|---|
| `#monitor` / `#monitor:overview` | `#overview` |
| `#monitor:logs` | `#logs` |
| `#monitor:config` | `#config:monitor` |
| `#monitor:backup` | `#config:backup` |
| `#overview` / `#logs` | 新增直接进入 |
| `#config:monitor|upstream|backup|alert` | 新增面板直达（`boot()` 现有 `parts[1]` 逻辑已通用）|

**其它兼容**
- 保留所有函数级 id（`#monBk` `#monBkNew` `#monLogPre` `#monCfgOut` `#nfChList` …），只换宿主容器 → 少踩 id 断链。
- 后端全部接口**不动**：`/api/alert/settings` 继续活着（兼容旧书签/外部脚本），只是前端不再调用。
- 无 DB 变更、无 settings 键变更 → 现有 `alert.cfg` 已由 `sys/notify.js` 自动迁移成多通道，实测确认即可。
- `window.MON` 的签名变了（只有 monitor.js 内部用，grep 已确认无外部引用）。

---

## 6. 验证清单（部署后逐项过）

1. 顶栏 6 个 tab 切换正常，`#tabs .tab.active` 与 `.page.active` 一一对应；`#page-monitor` 已不存在。
2. 旧 hash：`#monitor` → 概况；`#monitor:config` → 配置·录像巡检；`#monitor:backup` → 配置·配置备份；`#monitor:logs` → 日志。
3. 概况页：4 个时段切换、断流清单 5 个档位筛选、15s 自动刷新。
4. 配置·录像巡检：保存阈值/日报 → 刷新后保持；「立即巡检」「立即推送日报」有结果文案。
5. 配置·源端巡检：**独立保存**生效且不改动巡检阈值字段；「立即巡检源端」返回结果。
6. 配置·告警通知：多通道增删改、钉钉加签/邮件 SMTP 字段切换、「测这条」「发测试消息」。
7. 配置·配置备份：立即备份生成 tar.gz → 列表出现 → 下载 → 删除；导出 JSON 下载 → 导入 JSON 走确认弹窗 → 提示已恢复。
8. 日志页：4 个行数档位、导出 .log、倒序正确；`#panel-system` 已无重复按钮。
9. 权限三角色（admin / operator / viewer）：按 §3 表逐项看「看得到 / 403 文案」是否符合预期。
10. 视图：简易模式 / 专业模式切换后新组合法显示；375px 竖屏顶栏 6 个 tab 不折行不溢出。
11. 静态自检：`grep -rn "page-monitor\|renderLogs\|S.sub" public/` 应为 0 命中；`node --test test/selftest.js` 全绿。

---

## 7. 发布与回滚

- 版本：`onenvr/manifest` + `onenvr/app/server/package.json` → `2.1.0`（+ CHANGELOG.md 条目、README 里「监控」页签的表述）。
- 打包：`bash build.sh` → `dist/onenvr.fpk`；部署前备份 `/vol1/@appdata/onenvr/nvr.db`。
- 回滚：本方案**不动后端、不动库结构**，回滚 = 装回 2.0.0 的 `.fpk`，数据目录无需回退。
- 保留旧 `.fpk` 副本作为回滚点。

---

## 8. 待你确认的 5 个选择

1. **顶栏顺序**：A `实况·回放·配置·事件·概况·日志`（推荐，前四项不动）／ B `实况·回放·事件·概况·配置·日志`。
2. **告警通知**：A 旧单 Webhook 表单直接退场，只留多通道（推荐）／ B 两套并存。
3. **备份区**：A tar.gz 快照 + JSON 导出/导入 同放「配置备份」一页（推荐）／ B JSON 留在系统信息页脚。
4. **「监控与备份」组**：A 简易模式也显示（推荐，运维刚需）／ B 只专业模式。
5. **「日志」tab**：A 非 admin 隐藏（推荐）／ B 都显示，点进去给「仅管理员可见」。
