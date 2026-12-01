---
type: Security
---
- **Keep companion error diagnostics within the server trust boundary.** Companion failure envelopes retain recognized error codes and locally generated message, plugin and HTTP status diagnostics, but no longer forward remote error messages, details or arbitrary error codes. Successful result handling is unchanged.
