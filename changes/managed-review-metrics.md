---
type: Added
---
- **Managed review metrics for the operator.** With managed review switched on, the Prometheus exposition (`/metrics`, unbound `admin:metrics` token) now carries `reliquary_tc_managed_review_events_total{event}`, `_invalidations_total{cause}`, `_admissions_total{outcome}`, `_link_prompts_total{outcome}` and the gauges `_open{state}` and `_service_state{state}`, so admissions, decisions, expiries, executions, failures and a closed review service are visible. Labels are closed categories only: no vault, note path, account, client or review id. The series are not returned by `get_metrics`, and a deployment without managed review exposes none of them. Nothing to configure.
