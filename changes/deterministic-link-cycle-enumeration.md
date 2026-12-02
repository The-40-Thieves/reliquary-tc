---
type: Fixed
---
- Enumerate distinct simple directed cycles in deterministic path order within a work budget, rather than only reporting DFS back-edge loops. `find_link_cycles` now reports `page_truncated` separately from an incomplete matching count (`truncated`) and an incomplete longer-cycle count (`skipped_longer_truncated`).
