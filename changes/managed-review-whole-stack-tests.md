---
type: Added
---
- **Managed review is tested through the whole server for the paths other than one clean approval.** New suites start a managed deployment from its config file and drive it over HTTP for a decline, two decisions at once, an approved call resent at once, another caller reaching for an approved change, a note edited under an open review, every deadline at its exact boundary, an audit log that refuses a row at approval, at the start of execution and at its end, a restart between approval and execution, a revoked designation, and a marked deployment with a key left unset. Tests only: no behavior changes.
