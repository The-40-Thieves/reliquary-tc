---
type: Security
---
- **Dependency security updates.** `hono` moves to 4.13.28 (floor 4.13.26) for GHSA-fchq-xxfc-3c5m. This also brings in the fix for GHSA-mhwf-w6q6-q58w, which concerns applications on Bun behind a reverse proxy that protects routes by path. Two development-only packages move too: `axios` to 1.22.0 for GHSA-26pv-57r2-4g6r and `es-toolkit` to 1.53.2 for GHSA-mc5p-3gj7-h877. The bge-m3 model service now requires `transformers` 5.25 or later for GHSA-p9cj-vqc4-6qf6, and with it `huggingface-hub` 2.4 or later. If you run that service, reinstall it, from its lock or with `pip install -e .`.
