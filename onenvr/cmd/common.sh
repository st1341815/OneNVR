#!/bin/bash
# OneNVR —— FPK 公共库
# 由 cmd/main、install_callback、config_callback、upgrade_callback 共同 source。
#
# 配置模型：
#   - 数据库：Node 22 内置 SQLite，落在 ${TRIM_PKGVAR}/nvr.db，不需要外部数据库
#   - 录像目录：可选，留空使用 ${TRIM_PKGVAR}/video
#   - 时区：auto（跟随飞牛）| Asia/Shanghai | UTC
#   - Web 主端口固定 8080（manifest service_port + 桌面入口 + 健康检查三者一致）
#   - 存储与网络类配置由向导 / 网页共同写入 ${TRIM_PKGETC}/nvr.conf，
#     启动时统一转成 NVR_* 环境变量注入 Node，重启与升级都不丢。
#
# 对外接口：
#   nvr_resolve conf|wizard     读取配置（conf = nvr.conf 真源；wizard = 向导变量优先）
#   nvr_write_conf              写 ${TRIM_PKGETC}/nvr.conf（不写任何密码）
#   nvr_write_desktop_config    确保桌面直连入口存在（端口 8080）
#   nvr_init_admin 用户 密码     初始化管理员账号（密码只经环境变量传递，不落盘）
#   nvr_node_bin                返回可用的 Node 解释器路径
#   log / fatal / nvr_stage     日志

LOG_DIR="${TRIM_PKGVAR:-/tmp/nvr-var}"
LOG_FILE="$LOG_DIR/nvr.log"
BOOT_FILE="$LOG_DIR/nvr.boot"

log() {
  local msg="[nvr] $*"
  echo "$msg"
  { mkdir -p "$LOG_DIR" 2>/dev/null
    printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$msg" >> "$LOG_FILE" 2>/dev/null; } || true
}

fatal() {
  local msg="$*"
  log "错误：$msg"
  if [ -n "${TRIM_TEMP_LOGFILE:-}" ]; then
    { mkdir -p "$(dirname "$TRIM_TEMP_LOGFILE")" 2>/dev/null
      printf '%s\n' "$msg" > "$TRIM_TEMP_LOGFILE" 2>/dev/null; } || true
  fi
  exit 1
}

nvr_stage() {
  { mkdir -p "$LOG_DIR" 2>/dev/null
    printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" > "$BOOT_FILE" 2>/dev/null; } || true
  log "[阶段] $*"
}

CONF_DIR="${TRIM_PKGETC:-/tmp/nvr-etc}"
CONF="$CONF_DIR/nvr.conf"

# 默认配置与键清单：唯一真源是 server/src/sys/settings.js 的 DEFAULTS
# （外加 shell 独有的 ADMIN_USER / UI_LANGUAGE），由 tools/gen-defaults.js
# 在构建时生成为本目录 defaults.gen.sh。不要在这里手工增删配置键——
# 那正是历史上「升级配置回退丢设置」bug 的根源。
__nvr_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ ! -f "$__nvr_dir/defaults.gen.sh" ]; then
  fatal "缺少 $__nvr_dir/defaults.gen.sh（应由构建生成，请勿手改）"
fi
. "$__nvr_dir/defaults.gen.sh"
unset __nvr_dir

__nvr_read_conf() {
  # 按生成的 NVR_CONF_KEYS 清单动态收键：白名单内的键才赋值（防注入），
  # 白名单外的行原样留在文件里，由 nvr_write_conf 的 extras 逻辑保留。
  local k v
  while IFS='=' read -r k v || [ -n "$k" ]; do
    k="${k%$'\r'}"
    case " $NVR_CONF_KEYS " in
      *" $k "*) printf -v "$k" '%s' "$v" ;;
    esac
  done < "$CONF"
}

__nvr_apply_wizard_env() {
  # 录像目录是向导里唯一允许留空的字段，而「应用设置」表单的 initValue 就是空串。
  # 若直接把空串覆盖进来，用户在网页「存储管理」里设好的自定义目录会被清掉，
  # 历史录像看起来像凭空消失（实际只是回落到应用默认目录）。
  # 因此：留空 = 不改（保留 nvr.conf 里的值）；显式填 default = 回到应用默认目录。
  # 全新安装时 conf 不存在，VIDEO_DIR 本来就是空，留空仍按默认目录走，行为不变。
  if [ "${wizard_video_dir+x}" = "x" ]; then
    case "$wizard_video_dir" in
      '')                  ;;   # 保留已有值
      default|DEFAULT|auto) VIDEO_DIR="" ;;
      *)                   VIDEO_DIR="$wizard_video_dir" ;;
    esac
  fi
  [ "${wizard_timezone+x}"        = "x" ] && TIMEZONE="$wizard_timezone"
  [ "${wizard_segment_minutes+x}" = "x" ] && SEGMENT_MINUTES="$wizard_segment_minutes"
  # 安装向导里设的用户名要落进 nvr.conf，否则「应用设置 → 重置密码」会去改一个不存在的 admin
  [ "${wizard_admin_user+x}"      = "x" ] && ADMIN_USER="$wizard_admin_user"
  return 0
}

# 向导表单的 initValue 是静态的，fnOS 打开「应用设置」时会把它们原样提交回来。
# 若直接覆盖，网页「存储管理」里改过的时区 / 单段时长会被悄悄重置成默认值。
# 规则：向导值恰好等于表单默认值、且 nvr.conf 里已有不同的自定义值时，视为「用户没动这一项」，
# 保留原值。真要改回默认值，在网页「存储管理」里改即可（那里始终以用户选择为准）。
# 用法：nvr_guard_wizard_defaults <向导时区默认值> <向导单段默认值>，在 nvr_resolve wizard 之后调用。
nvr_guard_wizard_defaults() {
  local def_tz="$1" def_seg="$2" old_tz old_seg
  [ -f "$CONF" ] || return 0
  old_tz="$(sed -n 's/^TIMEZONE=//p' "$CONF" | head -n1 | tr -d '\r')"
  old_seg="$(sed -n 's/^SEGMENT_MINUTES=//p' "$CONF" | head -n1 | tr -d '\r')"
  if [ -n "$old_tz" ] && [ "$old_tz" != "$def_tz" ] && [ "${wizard_timezone:-}" = "$def_tz" ]; then
    TIMEZONE="$old_tz"
    log "时区保留原有 $old_tz（向导里的 $def_tz 是表单默认值，未视为用户修改）"
  fi
  if [ -n "$old_seg" ] && [ "$old_seg" != "$def_seg" ] && [ "${wizard_segment_minutes:-}" = "$def_seg" ]; then
    SEGMENT_MINUTES="$old_seg"
    log "单段时长保留原有 $old_seg 分钟（向导里的 $def_seg 是表单默认值）"
  fi
  return 0
}

# 录像目录规范化 + 安全检查：必须是绝对路径，拒绝危险字符
__nvr_clean_video_dir() {
  VIDEO_DIR="${VIDEO_DIR#"${VIDEO_DIR%%[![:space:]]*}"}"
  VIDEO_DIR="${VIDEO_DIR%"${VIDEO_DIR##*[![:space:]]}"}"
  [ -z "$VIDEO_DIR" ] && return 0
  while [ "$VIDEO_DIR" != "/" ] && [ "${VIDEO_DIR%/}" != "$VIDEO_DIR" ]; do
    VIDEO_DIR="${VIDEO_DIR%/}"
  done
  case "$VIDEO_DIR" in
    /*) ;;
    *) VIDEO_DIR=""; return 0 ;;
  esac
  case "$VIDEO_DIR" in
    *'"'*|*"'"*|*'`'*|*'$'*|*';'*|*'|'*|*'&'*|*'<'*|*'>'*|*'\'*|*'..'*|*$'\n'*|*$'\r'*|*$'\t'*)
      VIDEO_DIR=""; return 0 ;;
  esac
  [ "$VIDEO_DIR" = "/" ] && VIDEO_DIR=""
  return 0
}

__nvr_valid_port() {
  case "$1" in ''|*[!0-9]*) return 1 ;; esac
  [ "$1" -ge 1 ] && [ "$1" -le 65535 ]
}

# 整数范围校验：越界或非数字一律回落到默认值，避免非法值注入 Node
__nvr_clamp_int() {
  local x="$1" lo="$2" hi="$3" def="$4"
  case "$x" in ''|*[!0-9]*) echo "$def"; return 0 ;; esac
  if [ "$x" -ge "$lo" ] && [ "$x" -le "$hi" ]; then echo "$x"; else echo "$def"; fi
}

__nvr_validate() {
  case "$TIMEZONE" in
    auto|Asia/Shanghai|UTC|Asia/Hong_Kong|Asia/Taipei) ;;
    *) TIMEZONE="auto" ;;
  esac
  case "$SEGMENT_MINUTES" in
    1|2|5|10|15|30|60) ;;
    *) SEGMENT_MINUTES="5" ;;
  esac
  case "$RETENTION_DAYS" in
    ''|*[!0-9]*) RETENTION_DAYS="30" ;;
    *) [ "$RETENTION_DAYS" -ge 1 ] && [ "$RETENTION_DAYS" -le 365 ] || RETENTION_DAYS="30" ;;
  esac
  case "$DISK_FULL_POLICY" in
    overwrite|stop) ;;
    *) DISK_FULL_POLICY="overwrite" ;;
  esac
  # 录像盘硬配额：0 = 不限制；与网页 settings.validate 的 0..1048576 口径一致
  STORAGE_MAX_GB=$(__nvr_clamp_int "$STORAGE_MAX_GB" 0 1048576 0)
  case "$ONVIF_DISCOVER" in
    0|1) ;;
    *) ONVIF_DISCOVER="1" ;;
  esac
  # 设备发现参数：只放行安全字符与合法范围，避免把任意字符串带进扫描器
  case "$SCAN_SUBNETS" in
    *'$'*|*'`'*|*'"'*|*"'"*|*';'*|*'|'*|*'&'*|*'<'*|*'>'*|*'\'*|*'..'*) SCAN_SUBNETS="" ;;
  esac
  [ "${#SCAN_SUBNETS}" -gt 200 ] && SCAN_SUBNETS=""
  case "$SCAN_PORTS" in
    ''|*[!0-9,]*) SCAN_PORTS="554" ;;
  esac
  case "$SCAN_MAX_HOSTS" in
    ''|*[!0-9]*) SCAN_MAX_HOSTS="512" ;;
    *) [ "$SCAN_MAX_HOSTS" -ge 1 ] && [ "$SCAN_MAX_HOSTS" -le 4096 ] || SCAN_MAX_HOSTS="512" ;;
  esac
  case "$PROBE_TIMEOUT_MS" in
    ''|*[!0-9]*) PROBE_TIMEOUT_MS="5000" ;;
    *) [ "$PROBE_TIMEOUT_MS" -ge 1000 ] && [ "$PROBE_TIMEOUT_MS" -le 30000 ] || PROBE_TIMEOUT_MS="5000" ;;
  esac
  case "$DEFAULT_RECORD" in 0|1) ;; *) DEFAULT_RECORD="0" ;; esac
  case "$PROBE_REQUIRE" in off|warn|required) ;; *) PROBE_REQUIRE="warn" ;; esac
  __nvr_valid_port "$ALT_PORT"  || ALT_PORT="8081"
  case "$HTTPS_ENABLED" in 0|1) ;; *) HTTPS_ENABLED="1" ;; esac
  case "$HTTP_MODE" in both|redirect) ;; *) HTTP_MODE="both" ;; esac
  [ "$HTTPS_ENABLED" = "1" ] || HTTP_MODE="both"
  __nvr_valid_port "$HTTPS_PORT" || HTTPS_PORT="8443"
  __nvr_valid_port "$RTSP_PORT" || RTSP_PORT="8554"
  __nvr_valid_port "$HLS_PORT"  || HLS_PORT="8888"
  __nvr_valid_port "$API_PORT"  || API_PORT="9997"
  __nvr_valid_port "$RTMP_PORT" || RTMP_PORT="1935"
  case "$RTSP_PROXY" in 0|1) ;; *) RTSP_PROXY="1" ;; esac
  RTSP_PROXY_IDLE=$(__nvr_clamp_int "$RTSP_PROXY_IDLE" 5 600 20)
  # 转码规格：720P / 25fps / 2~3M、空闲 10 秒、x264 线程预算 50%
  TRANSCODE_MAX=$(__nvr_clamp_int "$TRANSCODE_MAX" 1 8 2)
  TRANSCODE_IDLE=$(__nvr_clamp_int "$TRANSCODE_IDLE" 5 600 10)
  TRANSCODE_GRACE=$(__nvr_clamp_int "$TRANSCODE_GRACE" 2 60 8)
  TRANSCODE_SCALE=$(__nvr_clamp_int "$TRANSCODE_SCALE" 0 2160 720)
  case "$TRANSCODE_SCALE" in
    0) ;;
    [1-9]|[1-9][0-9]|1[0-9][0-9]|2[0-3][0-9]) TRANSCODE_SCALE="720" ;;
  esac
  TRANSCODE_FPS=$(__nvr_clamp_int "$TRANSCODE_FPS" 5 60 25)
  TRANSCODE_BITRATE=$(__nvr_clamp_int "$TRANSCODE_BITRATE" 300 12000 2500)
  TRANSCODE_MAXRATE=$(__nvr_clamp_int "$TRANSCODE_MAXRATE" 300 16000 3000)
  if [ "$TRANSCODE_MAXRATE" -lt "$TRANSCODE_BITRATE" ]; then TRANSCODE_MAXRATE="$TRANSCODE_BITRATE"; fi
  TRANSCODE_CPU_PERCENT=$(__nvr_clamp_int "$TRANSCODE_CPU_PERCENT" 10 100 50)
  case "$TRANSCODE_QUALITY" in
    low|standard|high|custom) ;;
    *) TRANSCODE_QUALITY="custom" ;;
  esac
  case "$TRANSCODE_SOURCE" in
    auto|sub|main) ;;
    *) TRANSCODE_SOURCE="auto" ;;
  esac
  case "$TRANSCODE_ACCEL" in
    auto|off) ;;
    *) TRANSCODE_ACCEL="auto" ;;
  esac
  # 界面固定简体中文，不提供切换
  UI_LANGUAGE="zh"
  # 管理员用户名只用于定位账号，必须限制在安全字符集内（会拼进 SQL 查询参数）
  case "$ADMIN_USER" in
    ''|*[!A-Za-z0-9_.-]*) ADMIN_USER="admin" ;;
    *) if [ "${#ADMIN_USER}" -lt 3 ] || [ "${#ADMIN_USER}" -gt 32 ]; then ADMIN_USER="admin"; fi ;;
  esac
  __nvr_clean_video_dir
}

nvr_resolve() {
  local src="${1:-conf}"
  __nvr_defaults_reset
  if [ "$src" = "wizard" ]; then
    [ -f "$CONF" ] && __nvr_read_conf
    __nvr_apply_wizard_env
  else
    if [ -f "$CONF" ]; then
      __nvr_read_conf
    else
      __nvr_apply_wizard_env
    fi
  fi
  __nvr_validate
}

nvr_write_conf() {
  mkdir -p "$CONF_DIR" || return 1
  local tmp="$CONF.tmp.$$" k key line
  # 按生成的 NVR_CONF_KEYS 清单动态写出：新增配置键只改 settings.js 并重新
  # 生成 defaults.gen.sh，这里永远不会再漏键（历史上漏 4 个键导致升级丢设置）。
  {
    printf '# OneNVR 配置（飞牛应用向导与网页共用）\n'
    for k in $NVR_CONF_KEYS; do
      printf '%s=%s\n' "$k" "${!k}"
    done
  } > "$tmp"
  # 保留旧 conf 里本键表之外的行：网页新增的设置项、或未来新加的键，
  # 不会因为向导 / 覆盖安装整份重写 nvr.conf 而被抹成默认值。
  # 与 Node 侧 settings.write() 的 extras 逻辑对称，两边互不删对方专有键。
  if [ -f "$CONF" ]; then
    while IFS='=' read -r key line || [ -n "$key" ]; do
      key="${key%$'\r'}"
      case "$key" in ''|'#'*) continue ;; esac
      case " $NVR_CONF_KEYS " in *" $key "*) continue ;; esac
      printf '%s=%s\n' "$key" "$line" >> "$tmp"
    done < "$CONF"
  fi
  mv -f "$tmp" "$CONF" || return 1
  return 0
}

nvr_access_port() {
  # 与 manifest service_port / app/ui/config 桌面入口保持一致；系统注入为准，缺省 8080
  local p="${TRIM_SERVICE_PORT:-8080}"
  case "$p" in ''|*[!0-9]*) p="8080" ;; esac
  printf '%s' "$p"
}

# 桌面入口：直连方式，飞牛用你登录飞牛时的地址拼 http://<地址>:8080/
nvr_write_desktop_config() {
  local dest="${TRIM_APPDEST:-}"
  if [ -z "$dest" ] || [ ! -d "$dest/ui" ]; then
    log "未找到 ${dest:-<空>}/ui，沿用包内默认桌面入口（端口 8080）"
    return 0
  fi
  local tmp="$dest/ui/config.tmp.$$"
  cat > "$tmp" <<'EOF'
{
  ".url": {
    "onenvr.Application": {
      "title": "OneNVR",
      "icon": "images/icon_{0}.png",
      "type": "url",
      "protocol": "http",
      "port": "8080",
      "url": "/",
      "allUsers": true
    }
  }
}
EOF
  mv -f "$tmp" "$dest/ui/config" 2>/dev/null || {
    rm -f "$tmp" 2>/dev/null
    log "桌面入口写入失败（权限？），沿用包内默认入口"
    return 0
  }
  log "桌面入口已就绪（http://<飞牛地址>:8080/）"
  return 0
}

nvr_node_bin() {
  local b d
  b="$(command -v node 2>/dev/null || true)"
  if [ -z "$b" ]; then
    for d in /var/apps/nodejs_v24/target/bin /var/apps/nodejs_v22/target/bin; do
      if [ -x "$d/node" ]; then b="$d/node"; break; fi
    done
  fi
  printf '%s' "$b"
}

# 初始化管理员：密码只通过环境变量传入 Node 进程，不写入任何文件
# 用法：nvr_init_admin 用户名 密码 [1=已存在则重置密码]
nvr_init_admin() {
  local user="$1" pass="$2" reset="${3:-0}"
  if [ -z "$user" ] || [ -z "$pass" ]; then
    log "未提供管理员账号或密码，跳过初始化"
    return 0
  fi
  local node_bin server_dir
  node_bin="$(nvr_node_bin)"
  server_dir="${TRIM_APPDEST:-.}/server"
  if [ -z "$node_bin" ] || [ ! -x "$node_bin" ]; then
    log "未找到 Node 运行时，跳过管理员初始化"
    return 0
  fi
  if [ ! -f "$server_dir/src/tools/init-admin.js" ]; then
    log "缺少 src/tools/init-admin.js，跳过管理员初始化"
    return 0
  fi
  local rc=0
  # 必须注入 NVR_VIDEO_DIR：否则 init-admin.js 里的 config.build() 会把录像目录
  # 回落到硬编码默认 /vol1/nvr/video，包用户无权创建 → EACCES 崩溃 → 密码写不进库。
  NVR_DATA_DIR="${TRIM_PKGVAR:-/tmp/nvr-var}" \
  NVR_VIDEO_DIR="${VIDEO_DIR:-${TRIM_PKGVAR:-/tmp/nvr-var}/video}" \
  NVR_ADMIN_USER="$user" \
  NVR_ADMIN_PASS="$pass" \
  NVR_ADMIN_RESET="$reset" \
    "$node_bin" "$server_dir/src/tools/init-admin.js" || rc=$?
  if [ "$rc" -ne 0 ]; then
    log "管理员初始化失败（rc=$rc）"
  fi
  return 0
}

# VAAPI 硬件转码：让运行用户能打开 /dev/dri/renderD*（属主 root:render, 0660）。
# 飞牛以普通应用用户（${TRIM_USERNAME:-nvr}）运行本应用，该用户默认不在 render 组，
# open() 直接 EACCES —— FFmpeg 只会含糊地报 "No VA display found"，界面回落 CPU 软编。
# 安装/升级脚本以 root 执行，这里顺手加组（幂等）；组变更对已运行的进程不生效，
# 需要重启应用（升级流程本身就会重启）。
nvr_ensure_gpu_group() {
  [ "$(id -u 2>/dev/null)" = "0" ] || return 0
  local u="${TRIM_USERNAME:-nvr}"
  id -u "$u" >/dev/null 2>&1 || return 0
  local g cur
  for g in render video; do
    getent group "$g" >/dev/null 2>&1 || continue
    cur="$(id -nG "$u" 2>/dev/null || true)"
    case " $cur " in *" $g "*) continue ;; esac
    if usermod -aG "$g" "$u" >/dev/null 2>&1; then
      log "已把 $u 加入 $g 组（VAAPI 硬件转码需要，重启应用后生效）"
    else
      log "警告：把 $u 加入 $g 组失败（硬件转码会回落到 CPU 软编）"
    fi
  done
  return 0
}
