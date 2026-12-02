---
type: Security
config-schema-change: embeddings.baseUrl, embeddings.modelTier.dense.baseUrl, embeddings.modelTier.full.baseUrl, reranker.baseUrl
---
- **Keep provider URLs out of embedding and reranker request errors.** Configured endpoint prefixes must use HTTP(S), without userinfo, query parameters or fragments. Move supported credentials to the provider's dedicated key or token configuration. Errors retain the provider name, status or cause code, and configuration guidance instead of the full request URL.
