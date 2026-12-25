---
type: Security
---
- **The dependency scan skips one Pillow advisory in docs-ingest until 2027-01-31.** GHSA-rr9w-vmjp-9cg9 is a crash in Pillow's `ImageMath`, and no fixed release exists yet. Neither docs-ingest nor the packages it installs use `ImageMath`. The scan reports the advisory again after that date, and still reports it in every other lockfile.
