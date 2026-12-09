---
type: Added
---
- **Agent eval harness (`packages/server/eval/agent/`).** Compares three arms by agent outcome (task success, tool calls, tokens) instead of ranked lists: `control` with no tool, `grep` with `search_text` and `search_regex`, `graph` with `vault_graph_search`. Each arm is shown only its own tools, through a new `TAP_ALLOW` filter in the write-ergonomics tap proxy. The harness has a hard spend cap (60 USD by default) that stops the run before the next trial could cross it, a dry run against a fake client, a declared primary contrast, per-trial records a stopped run resumes from, and a control-arm leakage check. A paid run needs both `--live` and an API key in the environment. No paid run has been made and there are no results yet; nothing changes for a server user.
