---
type: Security
---
- **Verify local embedder runtime integrity.** The npm embedder verifies the host runtime's expected files, sizes and SHA-256 checksums against its packaged pins before importing the bundle. Unexpected entries, non-regular payload files and incorrect package identities are rejected.
