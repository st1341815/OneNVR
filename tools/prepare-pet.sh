#!/bin/bash
# 准备「宠物检测」依赖 —— 这两个东西和 media/ffmpeg、media/mediamtx 一样
# **不进 git**（体积大、可从公网获取），build.sh 会校验它们是否存在。
#
#   onenvr/app/server/node_modules/onnxruntime-node/   推理运行时（裁剪版，只留 linux/x64）
#   onenvr/app/server/node_modules/onnxruntime-common/ 它的公共包（1.2 MB）
#   onenvr/app/server/models/yolov8n.onnx              YOLOv8n（COCO，含 cat/dog）
#
# 用法：bash tools/prepare-pet.sh
# 需要：node + npm（能访问 registry.npmjs.org）、curl。
set -e
cd "$(dirname "$0")/.."

SERVER=onenvr/app/server
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "[1/3] 下载 onnxruntime-node"
( cd "$TMP" && npm i --no-audit --no-fund --silent onnxruntime-node >/dev/null )

echo "[2/3] 裁剪并安装（只留 linux/x64，删掉 271MB 的 CUDA 库）"
ORT="$SERVER/node_modules/onnxruntime-node"
mkdir -p "$ORT/dist" "$ORT/bin/napi-v6/linux/x64" "$SERVER/node_modules/onnxruntime-common"
cp "$TMP"/node_modules/onnxruntime-node/dist/*.js "$ORT/dist/"
cp "$TMP"/node_modules/onnxruntime-node/dist/*.d.ts "$ORT/dist/" 2>/dev/null || true
cp "$TMP"/node_modules/onnxruntime-node/package.json "$ORT/"
for f in libonnxruntime.so.1 onnxruntime_binding.node libonnxruntime_providers_shared.so; do
    cp "$TMP/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/$f" "$ORT/bin/napi-v6/linux/x64/"
done
cp -r "$TMP"/node_modules/onnxruntime-common/. "$SERVER/node_modules/onnxruntime-common/"
chmod 755 "$ORT/bin/napi-v6/linux/x64/onnxruntime_binding.node"

echo "[3/3] 下载 yolov8n.onnx"
mkdir -p "$SERVER/models"
if [ ! -s "$SERVER/models/yolov8n.onnx" ]; then
    curl -fsSL -o "$SERVER/models/yolov8n.onnx" \
      "https://huggingface.co/s1777/yolo-v8n-onnx/resolve/main/yolov8n.onnx"
fi
[ -s "$SERVER/models/yolov8n.onnx" ] || { echo "模型下载失败" >&2; exit 1; }

du -sh "$SERVER/node_modules" "$SERVER/models/yolov8n.onnx"
echo "OK —— 现在可以 bash build.sh"
