---
type: Security
---
- **Scope `explain_answer` to the vault being explained.** The tool read one principal's retrieval log and episodes without a vault filter, so a principal with grants on two vaults could see the query text and correlated episodes of one vault in an answer about the other. Retrievals recorded for another vault and episodes from another vault are now left out. A retrieval with no recorded vault is reported only when its chunk still resolves in the vault being explained.
