#!/usr/bin/env bash
# qwen-tei: the Qwen3 dense-embedding backend for ModelClient.embed
# (packages/server/src/model/tei.ts). Hugging Face Text Embeddings Inference serving
# Qwen3-Embedding with last-token pooling over the OpenAI-compatible /v1/embeddings
# endpoint. CPU vs GPU is ONLY the device: same contract, same pooling, so the TS
# adapter is unchanged either way. Weights persist in the tei-qwen-data volume.
#
# Usage:
#   ./run.sh                              # cpu, Qwen3-Embedding-0.6B (default)
#   ./run.sh gpu                          # gpu (--gpus all, arch-specific image)
#   ./run.sh cpu Qwen/Qwen3-Embedding-4B  # a bigger model on cpu
set -euo pipefail
# Git Bash / MSYS mangles the container-side "/data" mount and the model-id slashes when
# calling the Windows docker exe; disable POSIX path conversion for this script.
export MSYS_NO_PATHCONV=1
DEVICE="${1:-cpu}"
MODEL="${2:-Qwen/Qwen3-Embedding-0.6B}"
NAME="qwen-tei"
PORT="8085"
# Bind to loopback by default: TEI has no auth, so publishing on 0.0.0.0 would expose the embedding
# backend (and its host) to every machine that can reach this box. ModelClient.embed talks to it over
# localhost. Override BIND_HOST=0.0.0.0 only behind a trusted network + firewall.
BIND_HOST="${BIND_HOST:-127.0.0.1}"
IMAGE_REPO="ghcr.io/huggingface/text-embeddings-inference"
# Cap the warmup batch: TEI warms up a full --max-batch-tokens batch, and O(n^2) attention at the
# 16384 default OOM-kills the process during warmup (silently on Docker Desktop / WSL2). Our chunks
# are ~171 tokens, so 2048 is ample and keeps warmup small on both CPU and this 10 GB GPU.
BATCH_TOKENS="${BATCH_TOKENS:-2048}"
CLIENT_BATCH="${CLIENT_BATCH:-32}"
# The GPU image tag is the GPU's CUDA compute capability, NOT the generic "cuda" image: that generic
# image lacks sm_86 kernels and SILENTLY falls back to CPU on an RTX 30xx. 86=Ampere (RTX30xx/A10),
# 89=Ada (RTX40xx). Default 86 for this box's RTX 3080; other architectures require a verified digest.
CUDA_CC="${CUDA_CC:-86}"
case "$DEVICE" in
  cpu) DEFAULT_DIGEST="sha256:2538ea1c9640d3763b15af668039d24172d063b42337b0c27796fc2be180c78d"; GPU_FLAGS=() ;;
  gpu)
    GPU_FLAGS=(--gpus all)
    case "$CUDA_CC" in
      86) DEFAULT_DIGEST="sha256:bee0bdb887096229add91b6fdfcf95258c12eb9180e90dc86f3b4b25b86fc613" ;;
      89) DEFAULT_DIGEST="sha256:1a284d9ca1adcc20b78c261d4d052c06057f0a3cb49a15c5d2c00930f710fce2" ;;
      *) DEFAULT_DIGEST="" ;;
    esac ;;
  *)   echo "usage: $0 [cpu|gpu] [model-id]" >&2; exit 1 ;;
esac
IMAGE_DIGEST="${TEI_IMAGE_DIGEST:-$DEFAULT_DIGEST}"
if [[ ! "$IMAGE_DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]]; then
  echo "Set TEI_IMAGE_DIGEST to a verified sha256 image digest for your device." >&2
  exit 1
fi
IMAGE="${IMAGE_REPO}@${IMAGE_DIGEST}"

case "$MODEL" in
  Qwen/Qwen3-Embedding-0.6B) DEFAULT_REVISION="97b0c614be4d77ee51c0cef4e5f07c00f9eb65b3" ;;
  Qwen/Qwen3-Embedding-4B) DEFAULT_REVISION="5cf2132abc99cad020ac570b19d031efec650f2b" ;;
  *) DEFAULT_REVISION="" ;;
esac
REVISION="${TEI_MODEL_REVISION:-$DEFAULT_REVISION}"
if [[ ! "$REVISION" =~ ^[0-9a-f]{40}$ ]]; then
  echo "Set TEI_MODEL_REVISION to a verified 40-hex model commit." >&2
  exit 1
fi
docker rm -f "$NAME" >/dev/null 2>&1 || true
echo "starting '$NAME' device=$DEVICE image=$IMAGE model=$MODEL revision=$REVISION bind=${BIND_HOST}:${PORT} batch_tokens=$BATCH_TOKENS"
docker run -d --name "$NAME" "${GPU_FLAGS[@]}" \
  -p "${BIND_HOST}:${PORT}:80" \
  -v tei-qwen-data:/data \
  --pull always \
  "$IMAGE" \
  --model-id "$MODEL" \
  --revision "$REVISION" \
  --max-batch-tokens "$BATCH_TOKENS" \
  --max-client-batch-size "$CLIENT_BATCH"
echo "started. health: curl http://127.0.0.1:${PORT}/health   info: curl http://127.0.0.1:${PORT}/info"
