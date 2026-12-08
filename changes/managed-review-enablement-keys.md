---
type: Added
---
- **Two config keys for managed review, both off by default.** `managedReview.enabled` at the root is the deployment switch and `managedReview.enabled` on a vault entry is that vault's switch. Managed review needs the dedicated managed review deployment and both keys together, and stays unavailable for a vault unless all three are set. Changing either key changes the compiled review policy, so it invalidates pending reviews the same way other policy changes do.
