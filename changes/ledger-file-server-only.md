---
type: Changed
---
- **The vault's ledger file is kept for the server.** Vault tools can read `.reliquary/ledger.jsonl` but not write, move or delete it, and they cannot put another file or folder in its place. A call that tries gets `acl_denied` with the reason `ledger_file`, which `inspect_acl` reports too. This also covers the ledger of a vault inside another one; other files in the `.reliquary` folder stay open to the tools.
