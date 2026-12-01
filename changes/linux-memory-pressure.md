---
type: Added
---
- **Linux memory pressure diagnostics.** Health and Prometheus report available process swap, footprint and cgroup v2 memory limits, events and pressure; health warns about throttling and proximity to the high limit. Doctor checks its own cgroup against observed high-water marks. Existing RSS recycling semantics are unchanged.
