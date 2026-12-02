---
type: Security
---
- **Scope registered-vault metrics.** Vault-bound callers of `get_metrics` no longer receive the server-wide registered-vault gauge. Authorized unbound callers keep the global count, including when filtering counters to one vault.
