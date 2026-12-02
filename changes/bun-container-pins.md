---
type: Security
---
- **Pin the build and runtime Bun base image.** Both Dockerfile stages use the same immutable multi-architecture image index; the version coherence gate now requires valid matching digests as well as matching version tags.
