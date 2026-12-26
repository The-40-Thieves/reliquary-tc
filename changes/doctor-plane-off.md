---
type: Fixed
---
- **`doctor --probe` no longer reports healthy or switched-off background jobs as broken.** Weekly
  synthesis, the contradiction check and the audit run only when `plane.enabled` is true, which is
  not the default. The check ignored that: it warned that two enabled jobs had never written anything
  and that the audit reports had stalled. With the setting off, it now lists the two tables as off
  and says when the last audit ran. With it on, audit reports counted as stalled after 6 hours
  although the audit runs once a day; the limit is now a day plus two `plane.intervalMinutes`. Damage
  found by the last audit is still reported either way. Nothing to do.
