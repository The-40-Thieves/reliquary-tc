---
type: Fixed
---
- **The board approval gate and `board approve|deny` read the clock after they take the write lock.** Both read it before waiting for the lock, so a decision that expired during the wait could still let the retry through, and a new decision could be stamped with a stale time. Both now read the clock inside the transaction.
