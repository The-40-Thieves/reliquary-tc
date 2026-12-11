---
type: Security
---
- **The local reranker package locks protobufjs 7.6.6.** Version 7.6.5 has two advisories, GHSA-vr58-973w-rrxh (unbounded recursion in `Any.fromObject`) and GHSA-85hq-9rm8-3w8q. protobufjs comes in through onnxruntime-web; only the lockfile of `packages/reranker-local` changes.
