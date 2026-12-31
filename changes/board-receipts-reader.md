---
type: Added
---
- **A read-only reader of a hosted board's receipts.** It gives the vault ledger a board's newest receipt and the hash at each sequence number, computed from the receipt itself. Nothing uses it yet: boards are not hosted by a released server, and the ledger still anchors only the write-provenance chain.
