#!/bin/bash
# 一键构建 OneNVR 的 .fpk
# 用法：bash build.sh [fnpack路径]   （默认 /usr/local/bin/fnpack）
set -e
cd "$(dirname "$0")"

export PYTHONPATH=

PKG=onenvr
FN="${1:-/usr/local/bin/fnpack}"
[ -x "$FN" ] || { echo "找不到 fnpack：$FN" >&2; exit 1; }

echo "[1/6] 清理构建垃圾"
find "$PKG" -name '__pycache__' -type d -prune -exec rm -rf {} + 2>/dev/null || true
find "$PKG" -name '*.pyc' -delete 2>/dev/null || true

echo "[2/6] 校准权限"
find "$PKG" -type d -exec chmod 755 {} +
chmod 755 "$PKG"/cmd/*
# 二进制必须保持可执行，别被下面的 644 一刀切掉
find "$PKG" -type f ! -path "$PKG/cmd/*" -exec chmod 644 {} +
chmod 755 "$PKG"/app/server/media/ffmpeg "$PKG"/app/server/media/mediamtx 2>/dev/null || true
# 推理运行时（宠物检测）：.node 要被 dlopen，可执行位补回来（上面 644 一刀切会掉）
chmod 755 "$PKG"/app/server/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/onnxruntime_binding.node 2>/dev/null || true

echo "[3/6] 校验运行时二进制（ffmpeg / mediamtx）"
MEDIA="$PKG/app/server/media"
for b in ffmpeg mediamtx; do
    if [ ! -x "$MEDIA/$b" ]; then
        echo "缺少可执行文件：$MEDIA/$b" >&2
        echo "  这两个二进制不进仓库（见 README「运行时二进制」）：把同名的 ffmpeg / mediamtx 放进 $MEDIA/ 后重跑" >&2
        exit 1
    fi
done
if ! (cd "$MEDIA" && sha256sum -c mediamtx.sha256 >/dev/null 2>&1); then
    echo "mediamtx 校验和不匹配（$MEDIA/mediamtx.sha256）" >&2; exit 1
fi
echo "   ok  $(du -h "$MEDIA/ffmpeg" | cut -f1) ffmpeg · $(du -h "$MEDIA/mediamtx" | cut -f1) mediamtx（sha256 已核对）"

# 宠物检测依赖（可选功能：缺了只是「宠物检测不可用」，不拦构建）
PETORT="$PKG/app/server/node_modules/onnxruntime-node/bin/napi-v6/linux/x64"
PETMDL="$PKG/app/server/models/yolov8n.onnx"
if [ -f "$PETORT/onnxruntime_binding.node" ] && [ -f "$PETORT/libonnxruntime.so.1" ] && [ -s "$PETMDL" ]; then
    echo "   ok  宠物检测：$(du -h "$PETMDL" | cut -f1) 模型 · $(du -sh "$PKG/app/server/node_modules" | cut -f1) 推理运行时"
else
    echo "   ⚠ 宠物检测依赖缺失（缺 $PETMDL 或 $PETORT）—— 不影响录像，只是宠物检测不可用"
    echo "     补法：bash tools/prepare-pet.sh"
fi

echo "[4/6] 校验 manifest"
grep -q '^\[' "$PKG/manifest" && { echo "manifest 里出现 [section]，飞牛不认" >&2; exit 1; }
for k in appname version display_name desc source platform maintainer \
         desktop_uidir desktop_applaunchname ctl_stop checkport service_port; do
    grep -qE "^${k}[[:space:]]*=" "$PKG/manifest" || { echo "manifest 缺少 $k" >&2; exit 1; }
done
MAN_VER="$(awk '/^version[[:space:]]*=/{print $3; exit}' "$PKG/manifest")"
echo "   ok  manifest version = $MAN_VER"

echo "[5/6] 校验 JSON 配置"
for f in "$PKG/config/privilege" "$PKG/config/resource" $(ls "$PKG"/config/*.json 2>/dev/null); do
    [ -f "$f" ] || { echo "缺少 $f" >&2; exit 1; }
    python3 -c "import json,sys;json.load(open(sys.argv[1],encoding='utf-8'))" "$f" \
        || { echo "JSON 非法：$f" >&2; exit 1; }
    echo "   ok  $f"
done

echo "[6/6] 自检脚本"
if command -v node >/dev/null 2>&1; then
    node --test --test-reporter=tap test/selftest.js | tail -5
else
    echo "   (本机没有 node，跳过 node 自检)"
fi

echo "[build] fnpack build"
rm -f "$PKG"/*.fpk *.fpk 2>/dev/null || true
# 签名优先：飞牛应用中心对未签名包要「二次确认」，trim-cli / appcenter-cli 走不通（实测 code 10900）。
# 证书用 fnpack cert import 装过就用（Subject O 必须是 fnOS，CA:FALSE，EKU=codeSigning）；
# 没装过才退回 --nosign 出「仅本地调试」包。
if [ "${NVR_NOSIGN:-0}" = "1" ] || ! "$FN" cert status 2>/dev/null | grep -q "Cert:.*certificates/developer.crt"; then
    echo "   (未配置签名证书，退回 --nosign：该包装不到飞牛应用中心)"
    "$FN" build -d "$PKG" --nosign
else
    "$FN" build -d "$PKG"
fi

FK=$(ls -t ./onenvr.fpk "$PKG"/*.fpk 2>/dev/null | head -1)
[ -n "$FK" ] || { echo "构建失败：没有产出 .fpk" >&2; exit 1; }
mkdir -p dist && mv "$FK" dist/
echo "BUILD_OK  dist/$(basename "$FK")  ($(du -h "dist/$(basename "$FK")" | cut -f1))"

# 归档：dist/*.fpk 移到 /vol2/1000/Works/apkfpk/OneNVR-<manifest版本>.fpk
# （默认直接移走、不留在 dist/；目录不可写就保留在 dist/ 并提醒。
#   NVR_APK_ARCHIVE=其他目录 可换目标，=0 关闭归档）
ARCHIVE="${NVR_APK_ARCHIVE:-/vol2/1000/Works/apkfpk}"
if [ "$ARCHIVE" != "0" ]; then
    echo "[archive] 安装包归档 → $ARCHIVE"
    if mkdir -p "$ARCHIVE" 2>/dev/null && [ -w "$ARCHIVE" ]; then
        for f in dist/*.fpk; do
            [ -f "$f" ] || continue
            case "$(basename "$f")" in
                OneNVR-*.fpk) dst="$ARCHIVE/$(basename "$f")" ;;
                *)            dst="$ARCHIVE/OneNVR-$MAN_VER.fpk" ;;
            esac
            mv -f "$f" "$dst" && chmod 644 "$dst" && \
                echo "   ok  $dst  ($(du -h "$dst" | cut -f1) · sha256 $(sha256sum "$dst" | cut -c1-16)…)"
        done
    else
        echo "   ⚠ 归档目录不可写：$ARCHIVE（安装包留在 dist/）" >&2
    fi
fi
