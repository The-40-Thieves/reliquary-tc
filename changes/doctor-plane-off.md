---
type: Fixed
---
- **`doctor` no longer reports switched-off background jobs as broken.** Weekly synthesis, the
  contradiction check and the audit run only when `plane.enabled` is true, which is not the default.
  `doctor --probe` ignored that: it warned that two enabled jobs had never written anything and that
  the audit reports had stalled. With the setting off, it now lists the two tables as off and says
  when the last audit ran. With it on, the warnings are unchanged, and damage found by the last audit
  is still reported either way. Nothing to do.
