# Vendor-independent human confirmation: first-release design

Status (2026-12-07): these requirements have been implemented for the
selected scope, and the result ships switched off. Turning it on is a
separate step that follows an independent security review. That review has
not happened. The owner's direction authorized the build and did not waive
the review, and nothing here is a security sign-off. The requirements below
are kept as written; where the build decided an open point or differs from
the proposal, a dated "as built" passage says so. The switches are listed in
[the parent design](remote-human-approval.md#what-was-built).

See [the parent design](remote-human-approval.md) and the
[independent review brief](remote-human-approval-review-brief.md).

## Scope and operator policy

The selected first release is a single server instance supporting replacement
of one existing plain-text note in a managed vault with independently enforced
coordinated write ownership. Ordinary externally edited vaults are excluded
from browser approval in this release. See the [production design](remote-human-approval-production-security.md).
Creation, deletion, moves, renames, batches,
binary content and every operation without a complete review representation
are outside the independent browser interface. Preserve the existing
confirmation requirements and supported native form and CLI paths.

### Approval frequency and usability

Browser review is an alternative delivery path for an existing required
confirmation, not an additional confirmation policy. Ordinary authorized
reads, searches and writes that do not require confirmation continue as
before. For example, creating a new note does not acquire a browser review
requirement merely because remote review is enabled. Preserve the existing
policy for overwrites and other mutations. When native confirmation is
supported, do not require a second decision in the browser.

Keep the authenticated browser session usable across ordinary navigation.
Fresh user verification is required for each deliberate independent review
decision, not for every tool call, page view or status poll. Repeated client
delivery of the same outstanding request should not produce more human tasks
or renew its deadline. A retry never constitutes approval. Show the current
review status rather than repeatedly prompting the operator. Terminal
refusal and expiry remain terminal; do not automatically reopen them.

Related changes should eventually be reviewable as a single clearly bounded
change set with complete effect disclosure. That is a follow-up design, not
first-release batch support or permission to apply unreviewed changes.
No standing approvals or reduced confirmation requirements are introduced
by this usability decision.

### Operator authority

An explicitly authorized human operator may review an operation requested by
their own agent. The operator still authenticates separately from the agent.
There is no requirement for a second human in this release. Authentication
alone, whether human or agent, never grants operation approval authority.
Deployments requiring mandatory two-person approval must not enable this
first release. "Independent" refers to independence from the MCP host and
agent, not separation of duties between two humans.

The interface is disabled by default, including for already configured
browser authentication. Explicit enablement is required for the deployment
and each participating vault. The server administrator is responsible for
granting and revoking narrowly scoped operator authority. No delegation,
wildcard operator authorization, standing approval or automatic approval is
part of this release. External identity providers and multi-instance
coordination are deferred.

An administrator who also acts as an operator requires the same explicit
operator designation and read permissions. There is no browser self-service
enrollment or self-grant flow in the first release. Administrative changes
to operator authority and vault participation must be auditable. Revocation
must take effect before any subsequent review, decision or operation begins;
the precise consistency requirements need engineering review.

## Authority and privacy matrix

The following is the required policy, not a statement that existing
authentication infrastructure implements these permissions.

| Principal | Request a review | See content | Decide | Execute |
| --- | --- | --- | --- | --- |
| Unauthenticated visitor | No | No | No | No |
| Authenticated MCP caller | Only its otherwise permitted operation | Only through existing read authorization | No | Only through existing authorized tool execution |
| Browser user without approval authority | No | No additional access | No | No additional access |
| Authorized human operator | No additional agent authority | Only within explicit review and read authorization | Explicit decision for one eligible request | No independent execution authority |
| Server administrator | No additional agent authority | No implicit permission from administrative role | Only with explicit operator authority | No additional execution authority |

Requests to review or decide must be scoped to the appropriate vault, caller,
operation and authorized note. Review authority does not grant note read
access. The operator must be authorized to read the before and after content
they are reviewing. Existing account bounds, vault permissions, path
permissions and caller authorization remain independently applicable.
Uncertain or revoked identity or authority leaves review unavailable.

Initially, a review has one explicitly designated eligible operator. No
broadcasting to other operators, notification delivery or automatic
delegation is required for the first release. The operator opens the
authenticated review interface themselves. Requester identity must be
derived from the authenticated caller, not agent-provided display text.

The existing bundled browser authentication provides candidate identity
facilities. Its current account bounds are not an approval role. The mapping
from browser identity to explicit reviewer permissions, and its consistency
with application authorization, requires a separately reviewed design.

Require an explicit administrative grant covering the operator, vault,
authenticated caller and operation type. Administration is through an
operator-controlled CLI in the proposed first release, not through the review
page. Verify independently authorized note read access and the grant at every
review stage, including execution; default to deny when the identity mapping
or read permissions cannot be established. Account bounds alone never
establish this grant. The durable authority identity and its relationship to
the cache lifecycle remain open design decisions.

Show verified requester identity separately from any self-asserted client
name. Clearly label an unverified name. Operators must be able to locate a
review through the authenticated portal independently of a client-provided
link. Navigation must never constitute a decision.

## Review content

A supported operation must provide the actual proposed replacement of the
existing note, not a description inferred from an agent's narrative. The
review must cover the affected vault, exact note target, authenticated caller,
operation type, complete previous and resulting text, and material effects of
content policy processing. Use safe inert text presentation. Do not run or
render active content, load resources referenced in notes, or treat note text
as instructions. A diff may help the reviewer, but neither it nor a byte
count substitutes for the complete before and after text.

Only the resulting post-policy text, not pre-redaction proposed content,
is included alongside the authorized previous text. Identify that policy
processing changed the proposal without revealing redacted values. Review
must be unavailable when an effect cannot be fully represented or the
operator cannot read the necessary content. Markdown is shown as inert text,
not rendered as HTML. Exact text comparison must preserve line endings,
trailing newlines, encoding and Unicode distinctions. Require an explicit,
accessible representation of otherwise invisible characters. First-release
eligibility is limited to existing, regular UTF-8 note files with a complete
review representation; ambiguous encoding or unsupported presentation
remains out of scope.

Distinguish clearly between authentication, reviewing, approving, declining,
and the eventual operation outcome. The display must include expiry and
prominent notice of full replacement; changed whitespace, empty results and
content policy transformations must be understandable. Provide keyboard
navigation, screen-reader labels and alternatives to color-only diffs.
Never offer approval if any relevant effect cannot be represented completely.
Target WCAG 2.2 AA. Show absolute expiry and remaining time without a
color-only warning; provide sequential text comparison as an alternative to
side-by-side display. Verify accessible focus, decision labels and expiry
announcements in actual human testing.

Mandatory notices must identify material invisible-character changes,
bidirectional and format controls, BOM and mixed line endings without
requiring the user to enable a display toggle. Distinguish visual markers
from literal note characters. Provide accessible change navigation alongside
both complete versions, and give approval and refusal equal visual emphasis.
Policy notices must reflect the actual processing result, rather than
claims in note content. Validate these requirements on the maximum supported
text size; the current synthetic prototype does not establish them.

### Illustrative review screen (synthetic content)

```text
Review requested change
Signed in as: authorized operator (example)
Vault: demo                  Note: Tasks.md
Requested by: demo assistant
Operation: replace entire existing note
Review expires: shown in local time with time remaining

Before                         Proposed result
Prepare agenda                 Prepare agenda
Confirm room                   Confirm room
                               Share draft

Content policy: no transformations in this example
Full previous text and full proposed text are available above.

This decision covers this replacement only.
It does not grant the assistant additional permissions.

[Decline]   [Approve this change]
```

This is a text mockup, not an interactive browser test or approval control.
There is no default selection. A decision is never inferred from viewing the
screen or navigating to it. A refusal exits the review with a clear status.

### Interactive synthetic prototype

Open [the local HTML prototype](remote-human-approval-prototype.html) directly
in a browser. It is outside the server's served interfaces, uses hard-coded
synthetic text only, and has no vault connection, authentication, network
requests, persistent state, or approval authority. All decision controls
simulate presentation only.

Observed browser checks on 2026-12-03:

- Both complete versions and a synthetic policy-processed replacement were
  displayed as inert text with byte counts and final-newline information.
- Sequential comparison and keyboard whitespace toggling worked. The
  comparison stacked without horizontal overflow in the narrow browser pane.
- Keyboard decline moved focus to a status message and disabled decision
  controls. Simulated approval, decline, cancellation, pending expiry and
  expiry after approval produced distinct messages. A simulated approval
  awaiting execution expired rather than continuing to claim approval.
- The automated axe-core accessibility check reported 22 passes, zero
  violations, and zero incomplete checks on the pending example. No browser
  runtime errors were reported.
- Additional synthetic examples distinguish CRLF from LF, tabs and trailing
  spaces, missing final newlines, and a zero-byte replacement. The initial
  line-ending display gave only the generic final-line-feed description;
  the revised display reported two CRLF endings in the previous version
  and one LF with no final newline in the replacement.
- An exact-character-value view reports Unicode code points in order. In
  the synthetic composed/decomposed example, it distinguished the single
  composed character from a base character followed by a combining mark,
  and the corresponding eight- and nine-byte UTF-8 sizes. Keyboard
  toggling of this view worked. Rechecking the processed example and
  approval-expiry simulation gave the expected status. The final
  automated accessibility check again gave 22 passes and zero violations.

These results establish presentation behavior of the synthetic prototype,
not WCAG conformance, real human usability, identity verification,
authorization, actual operation execution or MCP interoperability.
The fixture text is not a validator of real vault bytes or a complete
representation of every possible note. Review eligibility for actual
content, security-sensitive display, and maximum supported text sizes
remain part of the production design review.

### Bounded server text inspection

`packages/server/src/vault/review-text.ts` implements a non-authorizing
inspector of already-supplied bytes. It preserves exact valid UTF-8,
including BOM, Unicode distinctions and line endings, refuses malformed
UTF-8 and text above the provisional 32 KiB limit, and never truncates a
representation. It does not open files, determine operation eligibility,
establish identity or store review data.

The existing overwrite handler supplies only the proposed replacement
after content policy processing to the inspector when within the limit.
Only byte count and allowlisted line-ending and display-control metadata may be used in
the native prompt; the decoded text is not included in the prompt or
refusal. Empty replacements are explicitly labeled. Larger writes retain
their existing native confirmation behavior with size information and no
inspection-derived line-ending detail. The review limit is not a write
limit. No before-content is exposed through this change.

The native form now includes fixed notices when the proposed bounded text
contains a BOM, mixed line endings, bidirectional or format controls, or
additional control characters. The server preserves the original text.
Long target and vault labels retain the beginning and end, and labels
shortened or sanitized by the server carry a short identifying digest.
These are summary improvements; full portal presentation and accessible
change navigation are still required.

This is a reusable component for future authorized review, not a complete
operation record, a browser integration, or a new approval authority.

## Expected lifecycle and outcomes

Review content is transient. A review is incomplete until a deliberate,
authorized human decision. The proposal does not define an approval token
format or modify the existing confirmation mechanisms.

| Situation | Required outcome |
| --- | --- |
| Eligible request awaiting review | No change; display only to an authorized reviewer |
| Human selects decline | Refusal is terminal for that review |
| Review expires | Refusal; no later execution based on that review |
| Requesting client declines, cancels or times out its own prompt | No decision; the review stays pending until it is decided, invalidated or expires |
| Operator closes the page without a decision | No approval; an abandoned review expires |
| Human selects approve | Approval applies only to the reviewed operation within a short execution window and never beyond the original review deadline; report awaiting execution, not completed |
| Operation begins | Distinguish executing from an outstanding or approved review; confirmation is not a completion acknowledgement |
| Reviewed operation, target or governing policy changes | Fresh review required; prior decision no longer applies |
| Relevant authorization or session changes | Invalidate the outstanding review or uncompleted decision |
| Review or authorization service unavailable | Refuse; no substitute browser decision |
| Concurrent decisions | One coherent final decision per review; no duplicate effects |
| Restart, feature disablement or removal of participation | Invalidate outstanding review data and uncompleted decisions |
| Operation completed successfully | Report success only when the effect is known to have completed |
| Operation is refused before any effect | Report refusal; do not automatically retry or reuse the decision |
| Execution result is uncertain | Report uncertainty; do not automatically repeat the operation or imply nothing changed |

The system may refuse automatically but cannot approve automatically.
Execution remains subject to current caller and reviewer authority, existing
tool and path policy, and consistency with the reviewed effect. Decision
integrity and failure consistency are mandatory acceptance requirements.
The decision must cover the complete previous and actual post-policy
replacement bytes, the exact operation and target, the relevant authority
and policy state, and its validity interval. Revalidate the review against
current state before showing content, recording a decision and executing.
A changed effect or governing policy requires fresh review. Existing native
confirmation primitives do not by themselves establish these properties for
the new mechanism. An unsuccessful or interrupted execution must never make
a prior decision reusable.
The browser only records the human's decision; it does not independently
execute the operation. An eligible operation may satisfy its existing human
confirmation requirement through the reviewed decision, but no permission
or other mandatory confirmation policy may be removed. Report the
operation-request lifecycle to the requesting client without review content
or unrelated request details. Explicit cancellation and abandonment before
execution are distinct: closing a browser tab does not establish that a
request was declined. Abandonment expires at the configured deadline. Once
execution has begun, do not promise that cancellation undoes an effect.
No new execution, credential issuance, or authorization path is specified
here. How these properties are established across the current identity and
application data lifecycles remains a security engineering review item.

### Lifecycle as built (2026-12-07)

The table above was checked against the code. One row was wrong for what was
built and has been corrected: there is no control by which a human or a
client cancels a review. The store has a `cancel` method and the audit has a
`cancelled` event, and nothing calls either. A review ends by approval and
execution, by decline, by expiry, or by invalidation.

The owner decided the following during the build, on 2026-12-06:

- The caller resumes by resending the identical call, without a
  confirmation token. There is no callback and no polling contract. If the
  review was approved and is still inside its execution window, that call
  performs the write.
- A client that declares both form prompts and URL prompts is shown the
  review link only. A client that declares form prompts only keeps the
  native form. A client that declares no prompts is given the review page
  address and the status of its own review in the refusal text.
- Declining or cancelling the link prompt in the client leaves the review
  pending. The prompt carries the page address; it is not a decision
  control.
- After a restart, the status of earlier reviews is unavailable to the
  caller and outstanding reviews are invalidated. The end-to-end test shows
  the audit recording `invalidated` at shutdown and the same call after the
  restart answered as a new request, with no mention of the earlier review.
- Two configuration keys, `managedReview.enabled` at the root and
  `vaults[].managedReview.enabled` on the vault, both default off.

Details of rows that hold as written:

- Approval is usable for two minutes and never past the review's
  fifteen-minute deadline.
- A write to the note by the managed service invalidates outstanding
  reviews of that note.
- Signing out voids a recorded approval and returns an undecided review to
  the reviewer's next session.
- The audit records `requested`, then one of `approved`, `declined`,
  `expired` or `invalidated`, then for an approved review
  `execution_started` followed by `execution_completed`,
  `execution_failed` or `execution_uncertain`.

The rows on concurrent decisions, on an unavailable review or authorization
service, and on uncertain execution were not rechecked in this pass. They
have their own suites under `packages/server/test`.

### Known properties of the built mechanism

These are facts about the implementation that a reviewer should weigh. None
is presented as acceptable or unacceptable.

- The client chooses what it declares. "Link only" for a client that
  declares both prompt kinds is a delivery choice, not a barrier: the same
  caller can declare form prompts only and confirm natively. When it does,
  the pending review is recorded as invalidated.
- The native confirmation path still records its own request row for a
  call, including a call that later executes by review.
- Authority can end in another process, for example a reviewer designation
  removed from the CLI. A sweep every 15 seconds ends the affected reviews.
  In the interval nothing can act on them, because every read of a review
  and the recheck when execution is claimed apply the same test first.
  Because of that sweep, the store's `invalidateDesignation`,
  `invalidateAccount` and `invalidateNote` methods have no callers.
- Preparing a review is budgeted at 20 preparations per caller per 60
  seconds. The resend after approval is also a preparation, so a caller that
  has spent its budget can have an approved write held back for up to 60
  seconds, which is half of the execution window.
- The budget key is the caller subject alone. Two clients of one account
  share it.
- A declined request is not admitted as a new review for two minutes. After
  that the identical call is admitted as a new review, and the refusal does
  not mention the earlier decline.
- The deployment template requires the hardened profile, under which an
  overwrite must by default name the hash of the note it replaces. That
  check runs before any review logic. A caller that resends the identical
  call after its reviewed write has completed is therefore answered with a
  concurrent-modification error, because the hash it names is no longer the
  note's. The "already applied after review" notice is reached only by a
  call that names no hash. The template does not check the hash requirement
  itself, so that is possible only where an operator has explicitly turned
  the requirement off.
- A reviewer designation needs the requesting grant and a read-only
  reviewing grant to be bound to the vault. Consent binds a grant to a vault
  only through the account's allowed vaults or a persona, and the reviewing
  grant must have no persona. The account's allowed vaults are set from the
  host with `reliquary-tc auth as vaults set`, so a designation can be
  created through product commands, in this order:
  1. `reliquary-tc auth as set-password` creates the operator account.
  2. `reliquary-tc auth as vaults set --user <name> --vaults <vault id>`
     limits the account to the one vault. From then on a grant approved
     without a persona is bound to that vault.
  3. In the browser, the operator approves the requesting client's grant
     (`read:notes write:notes`) and the reviewing client's grant
     (`read:notes` only), neither with a persona.
  4. `reliquary-tc auth as reviewers add <requesting grant id> --user <name>
     --read-grant <reviewing grant id>` records the designation. The grant
     ids come from `reliquary-tc auth as grants list`.
  Step 2 must come before step 3: a grant approved without a persona while
  the account is unbounded names no vault and cannot be designated. The end-to-end test
  follows this order with the same commands. Narrower suites still set the
  field or insert the grants directly in the database.
- Changing an account's allowed vaults does not revoke or edit a grant. The
  bound is read again at each code exchange, each refresh and each remembered
  consent. A grant whose vault is outside the new bound is refused there
  (`invalid_grant`, or the consent page asks again) and issues again if the
  bound later allows it. A grant that names no vault issues for the one
  allowed vault while the bound holds exactly one, and is refused while it
  holds several. Access tokens already issued work until they expire, except
  that a review request and a designation re-read the bound on every call.
  The command prints this per grant and needs `--yes` when a live grant
  would stop, resume or issue for another vault. This behaviour has not been independently reviewed.
- Review is offered for a path only where the filesystem distinguishes
  case. On other filesystems the call gets the ordinary refusal.

## Data and operational bounds

Proposed initial limits for review, subject to usability and resource
validation: a maximum of fifteen minutes per outstanding review; no extensions;
at most 32 KiB of complete UTF-8 text per version of a note; at most three
outstanding reviews per authenticated caller, ten per vault and fifty per deployment.
Requests exceeding any bound are unavailable to the browser interface. Do
not truncate content to fit a review. The text-only maximum across fifty
review records would be 3.125 MiB, before metadata and rendering overhead;
actual process and browser resource use must be measured before release.
The deadline applies to both review and any uncompleted approval. Propose
an additional execution window of at most two minutes after approval,
bounded by the original deadline. Revocation invalidates pending
decisions; logout invalidates a recorded approval and releases an undecided
review to the operator's next session. Limit repeated requests as well as concurrent requests, and
require a bounded cooldown for repeated identical declined requests.
As built, every figure in this paragraph is the implemented value, the
decline cooldown is two minutes, and preparations are limited to 20 per
caller per 60 seconds. None has been measured under load or reviewed.
The exact rate and cooldown limits require review and measurement. Validate
the proposed limit with assistive-technology users on worst-case supported
content. Narrow the supported content size or revise the lifetime if necessary
before release; expiration always means a fresh deliberate review, not an
implicit approval.

| Data category | Required handling |
| --- | --- |
| Review before/after content | Transient, restricted to authorized reviewers, removed on completion or invalidation; no durable review-body history |
| Request metadata | Minimum information necessary for review and lifecycle; no secrets or private content in notification or URL |
| Human decision | Minimal bounded audit information, distinct from an execution outcome |
| Operation outcome | Minimal audit status, time and correlation information; no note body, authorization credential or raw approval state |
| Operational metrics | Aggregate review counts, outcomes, expiry and service errors; no sensitive note, actor or credential labels |

Propose a maximum audit retention of thirty days, with a provisional ceiling
of ten thousand review audit entries, subject to the existing server audit
policy and a measured storage budget. As built, retention is thirty days and
the ceiling is 115,200 events, not ten thousand: it is sized to one vault
admitting ten reviews every fifteen minutes for the whole retention window at
four events per review, so that pruning always frees room before the ceiling
is reached. A new review is not admitted unless four more events fit. The
storage this implies has not been measured. Do not evict required audit records
to make decisions available. Refuse new approval decisions when required
audit records cannot be maintained or capacity is exhausted. If outcome
recording fails after an effect may have happened, surface uncertainty
rather than presenting a successful or definitely unchanged operation.
Restrict audit access and use minimal event category, time, authorized actor
and operation correlation metadata, excluding note bodies, credentials and
raw approval state. Apply cleanup and retention rules also to incidental
diagnostic records. Existing audit and snapshot obligations are not changed.
The decision and required audit record must be consistent before approval
is reported; neither may become usable independently after a failed
recording operation. Keep eventual execution outcome recording distinct.

Review pages carrying private content must not be cached or embedded by
unrelated origins. Require the established protections for authenticated
browser sessions and deliberate decisions. Require fresh per-decision human
verification attributable to the exact review and its effect. A recent
session alone is insufficient. User-verified WebAuthn is the proposed
first-release verification method; any alternative requires independent
review rather than an automatic fallback. The compatible authentication
experience must be reviewed and tested for accessibility before release.
Require server-authoritative expiry, private response headers, origin and
request authenticity protections, no framing, no inline production scripts
and no referrer disclosure. The prototype is not the production browser
security implementation.
Do not persist review content in browser local storage or history; minimize
browser-held content after review dismissal or expiry. Do not reveal
unrelated request existence or content in UI or refusal responses.
Client lifecycle reports must not disclose before-content sizes, changes,
or other private review metadata beyond existing caller read authority.

## Acceptance and independent review

| Dimension | Evidence required |
| --- | --- |
| Authority | Independent review of explicit operator and caller permission policy and existing authorization preservation |
| Content | Complete, correct post-policy effect shown for a normal single-note replacement, including a redacted replacement |
| Privacy | Review visibility limited to authorized human reviewers; no note bodies or credentials in routine notifications, errors or audit data |
| Lifecycle | Normal approval, refusal, cancellation, expiration, disablement, restart and unavailable service outcomes match the table |
| Integrity | Review applies only to the reviewed effect; current permissions and state remain authoritative; no duplicate effect |
| Operational limits | Measure bounds on worst supported inputs and outstanding-review capacity; verify cleanup and retention |
| Accessibility | Actual human can navigate, understand and deliberately accept or decline the exact change |
| Compatibility | Existing supported native forms and operator-controlled CLI behavior remain intact; unsupported clients are refused rather than given implicit approval |
| Prompt burden | Measure requests and human prompts during representative read, create, replacement and retry workflows; no new prompts for operations that previously required none, no duplicate native/browser decisions, and no repeated human tasks for one outstanding review |
| Live release | Human testing with disposable notes using representative modern form, URL-capable and legacy remote clients; demonstrate refusal without a completed human decision, including when the portal is disabled |

As of 2026-12-07 the lifecycle, integrity, compatibility and disabled-portal
rows have automated evidence only, including an end-to-end test through the
production composition root. The accessibility, prompt burden, operational
limits and live release rows have none for the built flow. The parent design
lists [the evidence still missing](remote-human-approval.md#evidence-still-missing).

Design approval and implementation acceptance are separate. This document
resolves the product policy and initial scope selected for review, but does
not establish implementation correctness. A human security reviewer must
evaluate the remaining identity, review-record and decision-integrity design
before new browser approval authority is enabled. Actual human usability and
client interoperability evidence are still required.

## Follow-up requirements review (2026-12-03)

Claude Code (Opus 5.5) and Codex CLI independently reviewed an earlier
version of this document using the same restricted, design-only approach
as the initial reviews. Both recommended proceeding to independent human
security review, not implementation acceptance or release. The current
document incorporates their common product-level recommendations, including
explicit requester identity, approval expiry, authorization and audit
availability, accessible text comparison, and privacy of processed content.
The proposed limits and policy refinements still require human review and
implementation validation; neither automated review grants security sign-off.

## Returned security architecture review

A further user-supplied AI review reported "Ready with required design
corrections" and eleven findings. This revision incorporates the defensive
product requirements for fresh per-decision verification, explicit reviewer
authority, complete effect integrity, single-use lifecycle, bounded execution
and request volume, trustworthy identity presentation, accessible change
visibility, browser protections, audit consistency and private status
reporting. The current native prompt's bounded target presentation also
requires a separate clarity improvement so similar long targets are not
indistinguishable. No new authorization path is implemented by these edits.

The following decisions remain for the qualified reviewer:

- Whether a human verification fallback is acceptable. The proposed narrow
  release requires user-verified passkeys without an automatic fallback.
- Which stable authenticated caller identities are eligible for explicit
  grants, including the relationship between the client and granting account.
- How authority, revocation, review state and audit consistency are maintained
  without granting additional access through the application cache lifecycle.
- How the requesting client resumes an approved operation and how execution
  and any uncertain outcomes are reported in the stateless transport.
  Decided by the owner on 2026-12-06 and built: the client resends the
  identical call. See "Lifecycle as built". The reviewer has not assessed it.
- Measured accessible review timing and worst-case presentation costs, and
  measured request-rate and cooldown limits.
- Consistent invalidation on configuration changes and vault removal.

The owner authorized progression to the
[production security design](remote-human-approval-production-security.md)
following the returned AI review. The corrected requirements are the
design baseline. Implementation followed. Independent verification of it and
activation remain separate, and neither has happened.
