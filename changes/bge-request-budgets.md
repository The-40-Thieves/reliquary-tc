---
type: Security
---
- **Bound BGE model-service request bodies and rerank text.** The service refuses bodies above `BGE_MAX_REQUEST_BODY_BYTES` (16 MiB by default) before JSON parsing. Reranking also applies the existing per-text limit and a configurable aggregate paired-text budget (`BGE_MAX_RERANK_CHARS`, two million by default) before model work. Oversized requests return HTTP 413; split large batches or adjust the limits deliberately.
