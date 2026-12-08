---
type: Fixed
---
- **A note being digested no longer makes a concurrent write to it fail on Windows.** The write-provenance digest kept the note open across awaits, and Windows refuses to rename over an open file, so a write arriving at the same moment failed with `EPERM` after it had been admitted. Files up to 8 MiB are now opened, hashed and closed in one step. Larger files are still streamed and keep that window.
