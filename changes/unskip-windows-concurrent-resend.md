---
type: Fixed
---
- **The concurrent-resend test for a reviewed write runs on Windows again.** It was skipped there while a concurrent reader could make a note's atomic write fail with EPERM. That is fixed, so the test now covers all platforms. Tests only; nothing to do.
