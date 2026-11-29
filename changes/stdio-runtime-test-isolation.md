---
type: Fixed
---
- **Stdio runtime tests no longer warm a local model.** The empty-vault lifecycle fixture selects an explicit test provider, verifies that model warmup is not applicable on both protocol eras, and always closes its runtime after an assertion failure. This prevents incidental model downloads and temporary-file leaks without changing production shutdown behavior.
