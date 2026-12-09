---
type: Fixed
---
- **Agent eval harness: summary cost and answer matching.** The summary written right after a trial aborted without a result now includes that attempt's cost ceiling; before, the charge only appeared after a later invocation. The answer check now matches an accepted string as a whole word, so `red` no longer passes on `hundred` and `7` no longer passes on `17`. The same whole-word rule now decides whether a question contains its own answer. A run directory holding a trial that ran with the wrong tool list is no longer resumed and its summary is marked invalid, and an attempt that left no record is charged once even when settling it was interrupted. Nothing changes for a server user.
