---
type: Security
---
- **Bound local model downloads.** The local embedder and reranker now stop downloads at the pinned manifest size, apply header, body-idle and total transfer deadlines, and await disk writes before reading more bytes. Failed transfers are cleaned up before retry; checksum verification and offline pre-staging remain unchanged.
