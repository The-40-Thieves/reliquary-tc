---
type: Security
---
- **Require immutable remote BGE model revisions.** The encoder and reranker default to fixed Hub commits; custom remote models require their own full commit IDs. Mutable refs require the explicit development setting `BGE_ALLOW_MUTABLE_REVISIONS=1`. Local directories are still supported. Update model pins intentionally and reindex when changing embedding identity.
