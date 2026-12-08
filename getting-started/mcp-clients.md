---
title: MCP client compatibility
description: MCP client connectivity and approval compatibility, separating measurements, reports and untested behavior.
---

**The connection matrix is incomplete on purpose.** Every measured cell was observed against a running server;
every unfilled one says `UNTESTED` rather than guessing. A compatibility matrix whose blanks are
inferred is worth less than no matrix, because a reader cannot tell which cells were measured.

Contributions welcome — the [reproduction steps](#reproducing-a-row) below are the whole method.

See also [`MCP-CLIENT-COMPAT-MATRIX.md`](https://github.com/The-40-Thieves/reliquary-tc/blob/main/docs/MCP-CLIENT-COMPAT-MATRIX.md)
for known MCP client versions' protocol-revision ceilings sourced from outside this repo
(not measured against a running reliquary-tc), alongside this server's own per-revision behavior for
client identity and the deprecated Logging/Roots/Sampling features.

## The matrix {#the-matrix}

Measured against **reliquary-tc 1.19.0** on **Ubuntu 24.04 aarch64** (Ampere), which is also the
platform of a required CI leg and of the maintainer's production deployment.

**Re-verified on 1.20.0 (2026-08-07)** by re-running the stdio probe from
[Reproducing a row](#reproducing-a-row). Every claim in the Claude Code row still holds: the
negotiated version is `2025-11-25`, `tools/list` returns exactly the three facade tools, each
carrying `name` / `title` / `description` / `inputSchema` / `annotations`, and the advertised
capabilities are `tools` / `prompts` / `resources` / `logging`. The captured output below is left at
its original 1.19.0 capture rather than restamped — it was a real observation on a real config, and
re-labelling it with a version it was not taken under would be the kind of quiet drift this page
exists to avoid.

**OAuth smoke-checked on 2026-10-12.** A separate live sign-in against the bundled authorization
server connected Claude Code, Codex CLI and the claude.ai custom connector used from Claude
Desktop over Streamable HTTP, then ran a vault tool from each. These checks update only the HTTP
and Auth cells below; they did not repeat the protocol, schema or facade measurements.

| Client | stdio | Streamable HTTP | Surface | `outputSchema` | Auth | Recommended `toolFacade.mode`[^mode] |
|---|---|---|---|---|---|---|
| **Claude Code** | ✅ connects | ✅ connects; OAuth checked 2026-10-12 | 3-tool facade | ✅ honoured | bundled OAuth on HTTP; none on stdio | `triad` — measured |
| **Codex CLI** | ✅ connects (0.159.2, headless) | ✅ connects; OAuth checked 2026-10-12 | 3-tool facade | `UNTESTED` | bundled OAuth on HTTP; none on stdio | `domain` — measured |
| Claude Desktop (claude.ai custom connector) | `UNTESTED` | ✅ connects; OAuth checked 2026-10-12 | `UNTESTED` | `UNTESTED` | bundled OAuth on HTTP | `triad` — unmeasured |
| Cursor | `UNTESTED` | `UNTESTED` | `UNTESTED` | `UNTESTED` | `UNTESTED` | `triad` — unmeasured, from docs |
| Gemini CLI | `UNTESTED` | `UNTESTED` | `UNTESTED` | `UNTESTED` | `UNTESTED` | `triad` — unmeasured, from docs |
| VS Code | `UNTESTED` | `UNTESTED` | `UNTESTED` | `UNTESTED` | `UNTESTED` | `triad` — unmeasured |

The remaining unfilled rows and cells need a desktop session driving GUI clients (or, for Gemini
CLI, a run nobody has done yet). Nothing about them is known to be broken; they simply have not
been exercised.

[^mode]: The facade mode to set for that client, and how firmly the evidence supports it — the
    measurement, its limits and the per-client reasoning are in
    [Choosing a facade mode per client](#choosing-a-facade-mode-per-client). **Measured** means
    real headless runs of that client; **unmeasured** means no run exists and the cell is a
    recommendation from the client's own documentation (or, for Claude Desktop and VS Code, only
    the shipped default).

**Why daily production use does not fill them.** It is reasonable to assume a server in constant use
must know which clients connect to it — reliquary-tc even captures `client_name` / `client_version`
from MCP `_meta`. In the maintainer's deployment those columns are `NULL` on every session, because
every request arrives through a gateway that presents its own principal; the end-user client sits
behind that hop and is structurally invisible to the server. So this matrix cannot be back-filled
from traffic, however much traffic there is. It needs **direct** client-to-server connections, which
is exactly what the reproduction steps below describe.

## Choosing a facade mode per client {#choosing-a-facade-mode-per-client}

`toolFacade.mode` picks what `tools/list` advertises (see the
[tool-surface facade](/tools/#tool-surface-facade)): `triad` (three meta-tools plus the standard `search`/`fetch` pair, the default),
`domain` (about a dozen `{ action, args }` domain tools) or `flat` (every tool, around 300 KB of
`tools/list` against about 2 KB for `triad`). Set it explicitly per client (`auto`, which guessed from the
client's name, is deprecated, now resolves to `triad` for every client, and will be removed in the next major version). Several clients now do their own progressive disclosure of MCP tools,
which could make the triad's find/describe layer redundant, so the three modes were run against
real headless clients on a fixed task set before any recommendation was written.

**Short answer: leave `triad` (the default) for Claude Code** (with its tool search on, which is its
default): no mode beat it by the margin fixed in advance, and where a mode differed, the difference was
cost, not whether the model found the right tool. **For Codex, set `toolFacade.mode: domain`**: all three
modes found the right tool every time (192 of 192 trials), and `domain` needed half the calls of `triad`
with no tool-not-found. `flat` is a near tie with it (see [Codex CLI](#codex-cli)). The shipped default
stays `triad`.

### How it was measured {#how-it-was-measured}

- **Pre-registered.** The task set, metrics and decision rule were frozen before the first measured
  run (`PREREGISTRATION.md`, sha256
  `aecd3a921eb4c5c272ef777a49ff9659104752b0623aa39a6cfbc9abbb339588`, recorded 2026-10-02T04:28:53Z).
  The harness is [`eval/write-ergonomics`](https://github.com/The-40-Thieves/reliquary-tc/tree/main/packages/server/eval/write-ergonomics)
  (`--facade triad|domain|flat --task-set facade`).
- **Tasks.** 16, all arm `main`: six write tasks that begin with a find step (tag a note found by title,
  bulk-tag five notes, update a memory observation, rename with backlinks, set a frontmatter field,
  append to a daily note) and ten read-and-answer discovery tasks (backlinks, outgoing links, dangling
  links, tags in a folder, notes by property value, open checkbox tasks, a canvas graph, a base view,
  memory recall, a full-text fact). Every verdict is a deterministic checker over the vault or the final
  answer.
- **Metrics.** Task success; calls-to-success (server `tools/call` plus the client's own tool-search
  calls, passing trials only); tool-not-found errors (the server's unknown-tool answers plus the
  client's own "no such tool" for a reliquary-tc tool).
- **Rule.** Modes within 2 trials of the best success are tied; among tied modes, fewer calls, then fewer
  not-found, then fewer tokens. The default is kept unless another mode beats it on success by more than
  the tie band, or ties it on success and is better on both calls and not-found. Detectable difference
  at 32 trials per cell is roughly 20–35 points of success rate; smaller gaps are "not distinguished".
- **Scope.** Claude Code 2.1.285 (`claude-sonnet-5-5`), Codex CLI 0.159.2 (default model `gpt-6.1-sol`,
  Pro plan; see [Codex CLI](#codex-cli) for its own pre-registration), reliquary-tc 1.31.8, stdio,
  local embedder (semantic search degraded, identical on every trial), a 1,357-note vault plus seeded
  notes. The note with unparseable frontmatter used by the write-ergonomics tasks was left out because it
  makes backlink, tag and base queries fail vault-wide, which would swamp this comparison.

### Claude Code {#claude-code}

Claude Code's client-side tool search is on by default: unless `ENABLE_TOOL_SEARCH` is set, MCP tools
are deferred and loaded on demand
([MCP docs](https://code.claude.com/docs/en/mcp#scale-with-mcp-tool-search)). The runs kept it on
(`ToolSearch` available) and, as a secondary arm, removed it (every MCP definition loads upfront, the
same effect as `ENABLE_TOOL_SEARCH=false`). 32 trials per mode and arm.

| Claude Code | success | median calls-to-success | trials with an error (errors) | tool-not-found | median billable tokens |
|---|---|---|---|---|---|
| `triad`, tool search on | 32/32 | 5 | 14 (17) | 0 | 6.5k |
| `domain`, tool search on | 32/32 | 4 | 32 (46) | 0 | 6.5k |
| `flat`, tool search on | 32/32 | 4.5 | 4 (4) | 0 | 9.0k |
| `triad`, tool search removed | 32/32 | 4 | 22 (23) | 0 | 5.4k |
| `domain`, tool search removed | 32/32 | 2 | 32 (42) | 0 | 4.1k |
| `flat`, tool search removed | 32/32 | 2 | 2 (4) | 0 | 3.9k |

Billable tokens are uncached input plus cache writes plus output, with the prompt cache warm from the
previous trial; read them as a ratio between rows, not as a price.

- **Success is at the ceiling (96 of 96 with tool search on), so it cannot separate the modes.** The
  deferred-tool path works: the model reads the advertised names, loads the one it wants with
  `ToolSearch`, and calls it, in every mode. No trial hit a "no such tool" for a reliquary-tc tool.
- **`domain` makes the model guess arguments.** Every one of its 32 trials had at least one validation
  error, usually the missing `vault`: a domain tool's schema is `{ action, args }`, so the per-action
  schema is not visible until the call fails. `triad` shows it through `describe_capability`, `flat`
  through the tool's own schema (4 trials with an error).
- **`flat` costs about 38% more billable tokens** with tool search on (a full list is loaded into the
  deferred set) and needs two `ToolSearch` calls per trial against one for the others, for no gain in
  success. Its calls-to-success (4.5 vs 5) is inside the tie band, so the default stands.
- **`triad` is one call longer** at the median than `domain`: the `describe_capability` step the
  client-side search makes partly redundant. That is a cost of one call, not a failure.
- **If you have turned tool search off** (secondary arm, descriptive, not part of the decision rule),
  `flat` and `domain` took half the calls of `triad` (2 vs 4) with the same success; `flat` also held
  errors to 4 against 23 and 42. That is the one setting where this data would favour changing the mode.

### Codex CLI {#codex-cli}

Codex defers every MCP tool behind its own `tool_search`; the feature flags that used to control it are
no-ops ([`codex-rs/features`](https://github.com/openai/codex/blob/main/codex-rs/features/src/lib.rs),
[PR #29486](https://github.com/openai/codex/pull/29486)). It has a known weakness that matters for any
find-then-call facade: `tool_search` can miss a deferred tool even when the query names it exactly
([#21503](https://github.com/openai/codex/issues/21503)).

The Codex cells were measured in a follow-up once the usage limit that cut the first matrix short had
lifted: a separate pre-registration (sha256
`e7402a1cff9681203275ee97af08c9b73b002474d744c937896bf57131675289`, recorded 2026-10-02T21:33:31Z, four
addenda) with the same 16 tasks, corpus, checkers, server build (reliquary-tc 1.31.8 at `eb637ce3`) and rule.
All three modes were re-run together, sequentially, one headless Codex process at a time, under Codex CLI
0.159.2 and one default model (`gpt-6.1-sol`, probed before and after every cell), because the earlier
`triad` cell did not record its model and its one miss was the since-fixed checker. 64 trials per mode
(4 reps, because the rule's "close cell" test asked for reps 3 and 4), every trial confirmed complete (a
`turn.completed` event, exit 0, a final message). The record is in
[the Codex cells measurement note](https://github.com/The-40-Thieves/reliquary-tc/blob/main/docs/plans/2026-10-02-facade-codex-cells-measurement.md).

| Codex CLI | success | median calls-to-success | trials with an error (errors) | tool-not-found | median billable tokens |
|---|---|---|---|---|---|
| `triad` | 64/64 | 5 | 7 (12) | 5 trials (10 events) | 20.4k |
| `domain` | 64/64 | 2.5 | 55 (65) | 0 | 20.5k |
| `flat` | 64/64 | 3 | 8 (8) | 0 | 20.8k |

- **Success is at the ceiling in every mode, so it separates nothing**; the rule falls through to
  calls, then tool-not-found. `domain` beats `triad` on both (2.5 against 5 calls; 0 against 5 trials
  with a tool-not-found), so the pre-registered rule picks `domain`.
- **`flat` is not distinguished from `domain`.** Its median is 3 calls against 2.5 (means 3.25 against 3.19),
  also with no tool-not-found, so the rule's own "close" test still flags the pair after four reps. The
  difference that does show is friction: `domain` had at least one validation error in 55 of 64 trials
  (49 of its 65 errors were the missing `vault`, the rest wrong argument shapes, because a domain action's
  schema cannot be seen before the call fails; every one was followed by a retry that worked), `flat` in 8. If you prefer fewer failed calls to fewer calls, `flat` is the equally
  supported choice for Codex.
- **Billable tokens do not differ** (20.4k, 20.5k, 20.8k), as expected: Codex defers every MCP tool behind
  `tool_search`, so the 318 KB `tools/list` of `flat` is not paid for upfront the way it is by a client
  that loads definitions.
- **`triad` costs about two more calls.** Its tool-not-found events are all the model guessing capability
  names (`search_entities`, `list_entities`, `delete_observation`) in `describe_capability` before finding
  the real one; every such trial still passed. The `tool_search` exact-name miss feared above did not show up in `flat` or
  `domain` (0 trials).
- **Against the first `triad` cell** (16 trials, 15 of 16, median 5 calls, 20.7k): the same behaviour, now
  64 of 64 with the fixed checker.

Caveats specific to Codex: one model (the CLI's default, `gpt-6.1-sol`, not pinned by the harness, and the
first `triad` cell's model was not recorded), one plan, headless runs with the shell tool off; the account
had Codex connectors available and no trial called one. A different default model could move the result.

### Clients that could not be run headless {#clients-that-could-not-be-run-headless}

These rows are **unmeasured — recommendation from docs**, not a result.

- **Cursor** — recommend `triad`. Cursor now keeps only tool names in static context and syncs tool
  descriptions to a folder the agent reads on demand
  ([Dynamic context discovery](https://cursor.com/blog/dynamic-context-discovery): "a small bit of static
  context, including names of the tools"; 46.9% fewer agent tokens in runs that called an MCP tool). A
  40-active-tool cap was reported on the
  [Cursor forum](https://forum.cursor.com/t/tool-specialized-agent-switching-in-cursor-dynamic-mcp-tools-management/74196);
  whether it still applies was not verified, but it is one more reason not to advertise `flat`.
- **Gemini CLI** — recommend `triad`. Each MCP tool is exposed as `mcp_<server>_<tool>`, characters other
  than letters, digits, `_`, `-`, `.` and `:` become `_`, and names over 63 characters are truncated
  ([MCP server docs](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md)).
  reliquary-tc's longest tool name is 28 characters, so `mcp_reliquary-tc_<tool>` stays under that limit in
  every mode; the choice is therefore about context cost, and the three-tool surface is the smallest.
  The page documents no deferral of MCP tools.
- **Claude Desktop, VS Code** — no client-specific evidence was gathered; keep the default.

### Caveats {#caveats}

One model per client, one 16-task set, one vault, a degraded embedder, stdio only. Success sat at the
ceiling for Claude Code, so the data separates the modes on cost and friction, not on whether a model can
find a tool. A task set where the right tool is harder to find (several near-duplicate tools, a much larger
vault) could separate them; the harness takes more tasks.

## Approval prompts when the client runs headless {#approval-prompts-when-the-client-runs-headless}

Some tools ask for a human confirmation (see [Human-in-the-loop](/security/hitl-elicit/)). A headless
client has no human to ask, and the two measured clients answer the server's `elicitation/create`
within milliseconds:

| Client | What it does headless | What the server returns | What to do |
|---|---|---|---|
| Claude Code (`claude -p`) | Advertises elicitation, then auto-**cancels** | `approval_not_obtained`, with a `recovery` that names the `reliquary-tc elicit` route | Offer the out-of-band route: mint a token with `reliquary-tc elicit` and let the agent retry, or run the operation yourself |
| Codex (`codex exec`) | Advertises elicitation, then auto-**declines** | `approval_declined`: a hard stop, the agent is told not to retry or mint a token | The agent cannot recover. Approve it yourself: mint the token with `reliquary-tc elicit` in your own shell and retry, or run the tool interactively |
| Cursor, Gemini CLI, Claude Desktop, VS Code | Not measured | | Follow the [HITL page](/security/hitl-elicit/); do not assume a prompt is rendered |

Measured in the write-ergonomics study with Claude Code 2.1.285 and Codex 0.159.2: both advertised
elicitation and answered within milliseconds without a human. The facade mode does not change this; it
applies in `triad`, `domain` and `flat` alike.

## Interactive approval over HTTP {#interactive-approval-over-http}

Connecting, signing in and reading notes do not establish that a client can deliver a human
approval. Approval support depends on the protocol and capabilities, not the AI vendor or the
facade mode. The server's supported routes and their requirements are described in
[Human-in-the-loop elicitation](/security/hitl-elicit/).

### Server compatibility {#server-compatibility}

The following is a server-behavior matrix, not a live vendor-client measurement.

| HTTP protocol era | Client capability | Expected server behavior |
|---|---|---|
| Modern (2026-07-28) | Form elicitation supported | Native confirmation round trip; the gated operation requires a completed affirmative confirmation |
| Modern (2026-07-28) | No elicitation or URL-only elicitation | No supported form round trip; the gated operation remains refused |
| Legacy (2025 era) | Any elicitation capability | No native approval round trip over HTTP; the legacy shim is stdio-only |

The server's automated compatibility tests cover the modern HTTP round trip and refusal
behavior, as well as the difference between HTTP and the legacy stdio shim. They do not
establish that a particular client displays a prompt or completes the round trip.

### Managed review {#managed-review}

The table above is the default. A dedicated deployment can switch on
[managed review](/deployment/managed-review/), which is off by default and not independently
reviewed. It adds a browser decision for one operation, a `write_note` call that replaces an
existing note, and changes these rows for that call only:

| HTTP protocol era | Client capability | Server behavior with managed review on |
|---|---|---|
| Modern (2026-07-28) | Form elicitation only | Unchanged: the native confirmation round trip |
| Modern (2026-07-28) | URL elicitation, with or without form | One link prompt opening the review page; the reviewer decides there with a passkey; the identical call sent again after approval writes once |
| Modern (2026-07-28) | No elicitation | Text refusal naming the review page; the same resend after approval |
| Legacy (2025 era) | Any | Text refusal naming the review page; the same resend after approval |

This too is server behavior covered by automated tests, with a synthetic authenticator in place of
a person. No client has been observed completing a managed review, and no human has yet made a
decision in a real browser. Every client is UNTESTED for this route until a record below says
otherwise.

The [current MCP revision](https://modelcontextprotocol.io/specification/versioning)
is 2026-07-28. Vendor support is changing: [Claude Code's runtime documentation](https://code.claude.com/docs/en/mcp#mcp-client-runtimes)
describes modern protocol support, while the [released Codex 0.173.0 source](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/features/src/lib.rs)
still marks its modern protocol feature under development and disabled by default.
Neither source establishes a successful interactive approval on this server.
The [SDK migration guide](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28)
also confirms the limitation of legacy stateless HTTP for native elicitation.

### Client evidence {#client-evidence}

| Client | Interactive remote approval evidence | Status |
|---|---|---|
| ChatGPT | [Reported refusal](https://github.com/The-40-Thieves/reliquary-tc/issues/1641), 2026-12-01; exact client/server versions, protocol and capabilities unknown | REPORTED, cause unverified |
| Claude Code | Interactive 2.1.288 read succeeded; subsequent gated overwrite displayed a native MCP form, the human accepted, and the exact requested change was verified | OBSERVED success |
| Codex CLI | Interactive 0.160.0 read succeeded; subsequent gated overwrite returned approval not obtained, with no prompt offered and the note unchanged | OBSERVED refusal; cause unverified |
| Claude Desktop / claude.ai connector | HTTP OAuth checked | UNTESTED |
| Gemini CLI / Antigravity | No interactive remote approval measurement | UNTESTED |
| Grok Build / xAI API | No interactive remote approval measurement | UNTESTED |
| Cursor / VS Code | No interactive remote approval measurement | UNTESTED |
| Google AI Edge Gallery | No interactive remote approval measurement | UNTESTED |
| Claude Messages API / OpenAI API connectors | No interactive remote approval measurement | UNTESTED |

The ChatGPT report and Codex observation do not establish that every remote client fails.
Claude Code completed an interactive approval against the same server build used for the
Codex refusal. Neither result establishes how a different client version or protocol negotiation
would behave. Headless results are not interactive results.

Both interactive CLI observations were made on 2026-12-03 UTC with a Linux x86_64
disposable test vault, a server built from commit `942fd50f` (CLI version reported as 2.0.1),
Streamable HTTP, the triad facade and separate test-only bearer credentials.

| Client/version | Negotiated protocol / advertised elicitation modes | User-visible prompt | Verified result |
|---|---|---|---|
| Codex 0.160.0 | Unknown / unknown | No native prompt offered, as reported by the user | Refusal; original note unchanged |
| Claude Code 2.1.288 | Unknown / unknown | Native MCP confirmation form observed and accepted by the user | Success; exact intended overwrite independently verified |

Claude Code used manual tool permissions with deferred tool search disabled for the successful
session. The client first prompted for permission to invoke the tools, then separately showed
the MCP server's confirmation form. A client-side tool permission is not the server's human
confirmation. The earlier tool-discovery problem was resolved by disabling deferred tool search;
that observation is specific to this restricted test session and is not a general recommendation
to disable it.

The negotiated protocol and advertised capabilities were not captured during either interactive
overwrite. A separate read-only diagnostic run on the same source commit and client versions
recorded only the server's protocol-era classification and the elicitation capabilities
available to it during ordinary capability-description calls:

| Client/version | Server-classified era | Elicitation information available on the request |
|---|---|---|
| Claude Code 2.1.288 | Modern | Form and URL modes declared; form support recognized |
| Codex 0.160.0 | Legacy | No client capabilities available on that request; form support not established |

This difference is consistent with the interactive results and the supported server routes above.
The diagnostic was run on a separate read-only test server, with no change to approval logic.
It was not a capture of the original approval requests or proof that Codex never advertises
elicitation. The exact negotiated revision of its interactive session remains unknown.
There is no evidence of a vendor-wide limitation.

### Reporting an approval compatibility result {#reporting-an-approval-compatibility-result}

Use an isolated test vault with disposable notes and a human operating the client's supported
approval interface. Keep authentication, permissions and confirmation requirements unchanged.
Record only the following observations for each client and mode tested:

- Date, client name/version, server version and facade mode.
- Negotiated protocol revision, transport and advertised elicitation modes, or `unknown` if
  unavailable.
- Whether the human saw a native approval prompt, and whether it was accepted, declined,
  dismissed or never completed.
- The outcome category, including `details.approval_delivery` and `details.approval_unavailable`
  when present, and whether
  the intended change occurred. Verify that a refused
  or unanswered operation leaves the test note unchanged.

Do not attach raw protocol traces, credentials, note contents, confirmation tokens or pending
approval state. Distinguish observed behavior from server-side diagnostics: an offered
confirmation does not prove that a user saw it.

Use a separate record for each interactive client and facade mode. Mark unknown fields
explicitly rather than inferring the negotiated revision or prompt support from the vendor:

| Date | Client and version | Server version | Transport / revision | Elicitation modes | Facade | Prompt observed / answer | Outcome / note changed |
|---|---|---|---|---|---|---|---|
| Not yet measured | Unknown | Unknown | Unknown | Unknown | Unknown | Unknown | UNTESTED |

For a managed review observation use this record. The decision must be made by an authorized
person in the browser, never by automation. In addition to the exclusions above, never record the
review page contents, a review id, or the passkey.

| Date | Client and version | Server version or image digest | Transport / revision | Elicitation modes | What the client showed (link prompt, text, nothing) | Reviewer decision in the browser | Result of the identical resend / note changed |
|---|---|---|---|---|---|---|---|
| Not yet measured | Unknown | Unknown | Unknown | Unknown | Unknown | Unknown | UNTESTED |

`reliquary-tc doctor` prints the server's side of the same events as the `hitl.approval-evidence`
check: client names, counts, closed codes and times. It shows what the server offered, not what a
person saw.

For the result to count as successful interactive approval, a human must see and accept the
supported confirmation and the intended change must be verified. A successful connection,
an advertised capability or a server test does not satisfy this criterion.

If a remote client cannot complete the prompt, stop the gated operation. A chat message
alone is not protocol approval. Use a compatible client or ask the server operator for
assistance through the existing human-controlled approval process. Do not repeatedly retry
without approval or treat an explicit decline as a recoverable cancellation.

## What was observed {#what-was-observed}

### stdio {#stdio}

The server announces itself and serves without a token:

```
security: profile=trusted-local auth=jwt readOnly=false strictRead=false requireCas=false http=on
reliquary-tc 1.19.0 ready on stdio (vault agents; native=on vec=on)
```

`initialize` returns:

```json
{ "protocolVersion": "2025-11-25",
  "serverInfo": { "name": "reliquary-tc", "version": "1.19.0" },
  "capabilities": { "tools":     { "listChanged": true },
                    "prompts":   { "listChanged": true },
                    "resources": { "listChanged": true, "subscribe": true },
                    "logging":   {} } }
```

`tools/list` returns exactly five tools — `find_capability`, `describe_capability`,
`call_capability`, plus the standard `search` and `fetch` — each carrying `name`, `title`, `description`, `inputSchema`, `annotations`.

**On the negotiated version.** A client that sends a 2025-era `initialize` gets `2025-11-25` back,
*even if it names a later version in the request*. That is correct rather than a downgrade: the
2026-07-28 revision **removed the initialize/initialized handshake entirely** (SEP-2575), so a
2026-era client does not handshake at all and is classified per request instead. Asking for
`2026-07-28` inside an `initialize` is a contradiction in terms, and the server resolves it the
only way it can.

Legacy support is deliberate and load-bearing, not residual: the gateway in front of the
maintainer's deployment pins an MCP client whose ceiling is `2025-11-25`. Dropping the older era
would take that plane down.

### Streamable HTTP {#streamable-http}

Requires a bearer token, and refuses cleanly without one — HTTP `401` with a well-formed JSON-RPC
error rather than a bare status or a hang:

```json
{ "jsonrpc": "2.0", "error": { "code": -32001, "message": "missing bearer token" }, "id": null }
```

Authenticated, `describe_capability` returns a full JSON Schema `output_schema` alongside
`required_scopes` and `annotations { read_only, destructive }`.

**Auth applies per transport.** With `auth.mode: "jwt"` configured, HTTP demands a bearer while
stdio does not — stdio's trust boundary is the process boundary. Worth knowing before exposing a
port.

### Cross-platform {#cross-platform}

Four `build-test` legs are **required** on every pull request:

| leg | |
|---|---|
| `ubuntu-latest` | x86_64 |
| `ubuntu-24.04-arm` | **aarch64** |
| `macos-latest` | |
| `windows-latest` | |

The Intel macOS legs (`macos-15-intel`, `macos-26-intel`, x86_64) run on every pull request too, but
they are not required.

The aarch64 leg is not padding. `search/vec.ts` records the same commit producing nDCG@10
**0.8028** on aarch64 and **0.8414** on x86_64 — while `recall_at10` and the candidate counts
matched *exactly*. The difference is **tie ordering**, not retrieval quality: chunks with identical
content embed to bit-identical distances, and on that corpus the rank-10 distance spans the top-10
cut, so the tie order decides top-10 membership. Ranking metrics move; set-based ones do not.

That is a narrow effect on a duplicate-heavy fixture rather than a statement about arm retrieval
being worse. It is still the reason arm is a first-class target rather than a portability
courtesy — a platform where the SAME commit's ranking metrics can diverge like this is one the
required `build-test` matrix has to catch on every PR, not one measured occasionally and trusted
the rest of the time.

## Reproducing a row {#reproducing-a-row}

### stdio {#stdio-1}

Pipe a handshake straight into the server; no client required.

```bash
printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"probe","version":"0.1"}}}' \
  '{"jsonrpc":"2.0","method":"notifications/initialized"}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
| reliquary-tc serve ./my-config.json
```

The process stays alive after answering — stdio has no end-of-stream. Read the responses and stop it.

### Streamable HTTP {#streamable-http-1}

```bash
curl -s -X POST http://127.0.0.1:8765/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Authorization: Bearer <token>' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"probe","version":"0.1"}}}'
```

Omit the `Authorization` header to observe the refusal path.

## What each column means {#what-each-column-means}

- **stdio / Streamable HTTP** — whether the transport connects and completes a handshake at all.
- **Surface** — whether the client is shown the 3-tool facade (`find_capability` /
  `describe_capability` / `call_capability`) or the full per-tool catalogue. The facade exists
  because tool-selection quality collapses well before a catalogue this size (the measured per-client advice is [above](#choosing-a-facade-mode-per-client)).
- **`outputSchema`** — whether the client requests and honours structured output. The server emits
  `structuredContent` whenever a tool declares an output schema, including on the **error** path so
  a model can self-correct from the validation issues. Every result also carries a text block that
  answers the call on its own, for clients that read only `content`. If a client mishandles the
  advertised schema itself, set `toolFacade.outputSchema: omit` (see
  [MCP compatibility](https://github.com/The-40-Thieves/reliquary-tc/blob/main/docs/MCP-COMPATIBILITY.md)).
- **Auth** — which transports demand a bearer under `auth.mode: "jwt"`.
