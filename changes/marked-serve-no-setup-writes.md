---
type: Fixed
---
- **A managed review deployment no longer auto-writes a config.** With `RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT=1`, `serve` started with no config path and no `RELIQUARY_TC_CONFIG` used to reach the first-run setup fallback, which could write `~/.reliquary-tc/config.json` before the deployment's config check refused it. It now exits at once with `managed review deployment: needs an explicit config` and writes nothing. A marked deployment that relied on the default config location must name that file by argument or in `RELIQUARY_TC_CONFIG`. Unmarked runs are unchanged.
