#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

# Make the launcher observable without running Docker or contacting the registry.
docker() {
  printf 'arg=%s\n' "$@"
}
export -f docker
unset TEI_IMAGE_DIGEST TEI_MODEL_REVISION CUDA_CC

check_launch() {
  local output="$1"
  local revision_pattern=$'arg=--revision\narg=[0-9a-f]{40}'
  [[ "$output" =~ arg=ghcr.io/huggingface/text-embeddings-inference@sha256:[0-9a-f]{64} ]] ||
    { echo "expected digest-pinned image" >&2; exit 1; }
  [[ "$output" =~ $revision_pattern ]] ||
    { echo "expected immutable model revision" >&2; exit 1; }
}

cpu_output="$(bash run.sh)"
check_launch "$cpu_output"
[[ "$cpu_output" != *"arg=--gpus"* ]] || { echo "CPU launch must not pass GPU flags" >&2; exit 1; }
gpu_output="$(bash run.sh gpu)"
check_launch "$gpu_output"
[[ "$gpu_output" == *$'arg=--gpus\narg=all'* ]] || { echo "GPU launch must pass GPU flags" >&2; exit 1; }
check_launch "$(CUDA_CC=89 bash run.sh gpu)"
check_launch "$(bash run.sh cpu Qwen/Qwen3-Embedding-4B)"
check_launch "$(TEI_IMAGE_DIGEST=sha256:bee0bdb887096229add91b6fdfcf95258c12eb9180e90dc86f3b4b25b86fc613 \
  TEI_MODEL_REVISION=97b0c614be4d77ee51c0cef4e5f07c00f9eb65b3 bash run.sh gpu)"
if TEI_IMAGE_DIGEST=cpu-1.9 bash run.sh; then
  echo "expected non-digest image to be refused" >&2; exit 1
fi
if TEI_MODEL_REVISION=main bash run.sh; then
  echo "expected mutable model revision to be refused" >&2; exit 1
fi
if CUDA_CC=90 bash run.sh gpu; then
  echo "expected an explicit digest for an unpinned architecture" >&2; exit 1
fi
echo "TEI launch contracts passed"
