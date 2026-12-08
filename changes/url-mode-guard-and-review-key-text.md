---
type: Fixed
---
- **The `managedReview.enabled` descriptions no longer call the keys reserved.** The config reference and the JSON Schema said nothing admits or runs a review on them. That stopped being true when managed review started admitting a reviewed `write_note`. The text now says what the keys do: managed review stays unavailable for a vault unless the dedicated deployment, the root key and the vault's key are all set. No behaviour changes. The test that guards URL-mode prompts also now sees the managed review link prompt and allows only that one sender.
