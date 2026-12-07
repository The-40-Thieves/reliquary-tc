---
type: Security
---
- **The native crate's lockfile moves `serde_json` from 1.0.151 to 1.0.157 (RUSTSEC-2026-0649).** The crate reaches the native package only through the benchmark dev-dependency, so no shipped binary contained the affected code. Nothing to do for users.
