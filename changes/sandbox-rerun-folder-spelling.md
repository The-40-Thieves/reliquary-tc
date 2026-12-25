---
type: Fixed
---
- **A sandbox rerun no longer fails on a vault with a file named like a protected folder's parent.** On a case-sensitive filesystem, `session_rerun` and `rerun --sandbox` stopped with `ENOTDIR` when `.obsidian` or a renamed config folder linked to a folder such as `Deep/Cfg` and the vault also held a file named `deep`. The copy now recreates the folders it leaves out under their exact names on disk. They stay denied in the copy, as before.
