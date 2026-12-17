---
type: Fixed
---
- **The board approval gate checks a decision's expiry after it takes the write lock.** It read the clock before waiting for the lock, so a decision that expired during the wait could still let the retry through. It now reads the clock inside the transaction.
