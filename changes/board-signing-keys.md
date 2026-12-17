---
type: Added
---
- **A key store for agent coordination board signing keys.** `boardKeyStore(authKeysDir)` keeps one Ed25519 seed per board in `auth-keys/board-<board>.key`, under the same owner-only file checks as the registry's signing keys, and `boardKeyId(seed)` gives the board's `ed25519:` key id. Board keys are not registry keys: they are never rotated, never published in the JWKS and never accepted for a token, and a board key file alone does not mark the auth registry as initialised. Nothing uses the store yet; it is the key store a mounted board host will take.
