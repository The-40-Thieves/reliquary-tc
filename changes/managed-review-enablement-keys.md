---
type: Added
---
- **Two reserved config keys for managed review, both off by default.** `managedReview.enabled` at the root is the deployment switch and `managedReview.enabled` on a vault entry is that vault's switch. The keys do nothing yet: no code admits or runs a review on them, and managed review remains unavailable whatever their values. A later release will require the dedicated managed review deployment and both keys together. Changing either key changes the compiled review policy, so it invalidates pending reviews the same way other policy changes do.
