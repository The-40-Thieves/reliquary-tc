---
type: Security
---
- **Idempotent results are bound to the effective authorization of the original operation.** Cached results require the same effective grant, including OAuth client and folder policy, and current path checks. An older or differently authorized completed result is withheld without releasing the operation's key. Verify the operation's state before issuing a new request. Upgrade all processes sharing a cache database together.
