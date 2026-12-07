---
type: Added
---
- **Managed review now admits and runs a reviewed `write_note`, off by default.** It needs the dedicated managed review deployment and both `managedReview.enabled` keys (the root key and the vault's own); with any of the three missing, `write_note` behaves exactly as before and nothing is admitted. When all three are set, an overwrite that the confirmation gate refuses is queued for the designated reviewer, and resending the identical call after approval writes the reviewed bytes once. The refusal the caller sees does not change in this release: it is still the ordinary confirmation refusal and says nothing about the review. Turning either key off stops admission on the next call.
