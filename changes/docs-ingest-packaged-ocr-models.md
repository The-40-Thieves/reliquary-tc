---
type: Security
---
- **docs-ingest reads scanned pages with OCR models from its own lockfile.** OCR for PDFs and images now always uses RapidOCR on ONNX Runtime with the model files inside the `rapidocr` package, which `uv.lock` pins by hash. Before, when ONNX Runtime was not installed, OCR fell back to a PyTorch engine that downloaded its models on first use without verifying them. The `parse` extra now installs `onnxruntime` and `rapidocr`; run `uv sync --extra parse --extra extract` after updating (`uv sync` removes any extra you leave out), or PDF parsing stops with an error saying ONNX Runtime is missing. OCR runs on the CPU unless you replace `onnxruntime` with a GPU build.
