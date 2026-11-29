---
type: Fixed
---
- **Handle macOS SQLite close contention after successful writes.** The Bun adapter now retries a code-less `database is locked` close error without turning a completed CLI command into a failure. Other close errors still propagate, and transaction error classification remains message-blind.
