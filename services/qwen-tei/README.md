# Qwen TEI sidecar

Run `bash run.sh` for CPU, `bash run.sh gpu` for Ampere (compute capability 86), or
`CUDA_CC=89 bash run.sh gpu` for Ada. The default Qwen3-Embedding-0.6B model and the
optional Qwen3-Embedding-4B model have fixed Hub commit revisions.

The launcher pins the published TEI `1.9` CPU, 86 and 89 image indexes by digest.
The other previously documented GPU architecture tags did not resolve when these pins
were recorded. Use `TEI_IMAGE_DIGEST=sha256:<64-hex-digest>` for a different supported
architecture or a reviewed image update. Obtain the digest from the official registry
manifest for the intended architecture (for example, `docker buildx imagetools inspect
ghcr.io/huggingface/text-embeddings-inference:86-1.9`); review the image before selecting it.
The launcher always uses a digest under the official image repository, never a bare tag.

For a reviewed model update or another model ID, set `TEI_MODEL_REVISION` to the full
40-character commit from the model's official Hub revision. A branch, tag or missing
pin for an unfamiliar model is rejected before replacing the running container.
Changing model revisions can change retrieval behavior; follow the model migration
guidance and reindex when necessary.

Run `bash test-run.sh` to validate launch arguments without Docker or model downloads.
Pins fix the selected snapshot identity, not the trustworthiness of its contents.
