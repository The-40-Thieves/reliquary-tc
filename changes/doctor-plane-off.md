---
type: Fixed
---
- **`doctor --probe` no longer reports healthy or switched-off background jobs as broken.** Weekly
  synthesis, the contradiction check and the audit run only when `plane.enabled` is true, which is
  not the default. The check ignored that: it warned that two enabled jobs had never written anything
  and that the audit reports had stalled. With the setting off, it now lists the two tables as off
  and says when the last audit ran. With it on, audit reports counted as stalled after 6 hours
  although the audit runs at most once a day; the limit is now a day plus two
  `plane.intervalMinutes`, and the warning names it. Damage found by the last audit is still reported
  either way. Tables that hold rows but whose writer is now switched off are listed as `writerOff`. If
  you run `consolidate --once` from your own scheduler, watch `latestAgeHours` in the JSON output.
