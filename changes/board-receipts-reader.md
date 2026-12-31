---
type: Added
---
- **A read-only reader of a hosted board's receipts.** It gives the vault ledger a board's newest receipt and the hash at each sequence number, computed from the receipt itself. The ledger uses it to anchor the receipts of the boards hosted for a vault, and `reliquary-tc ledger verify` to check them.
