---
type: Added
---

- **A `ledger` config section anchors each listed vault's provenance chain head in git.** Every `ledger.intervalMinutes` (default 15) and on shutdown, a head that moved gets a signed line in the vault's `.reliquary/ledger.jsonl`, which is staged and committed through the companion plugin's git bridge. Anchoring is off unless a vault is listed, logs once and stays off where the vault has no companion git bridge, and waits to commit while any other file is staged, so it never commits the user's staged work. The ledger's verifier checks every anchor's signature and that the chain still holds each anchored head, so a chain rewritten, truncated or forked after an anchor is caught.
