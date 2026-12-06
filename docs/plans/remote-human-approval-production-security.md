# Production security design: remote human approval

Refs [#1641](https://github.com/The-40-Thieves/reliquary-tc/issues/1641).

Status: owner authorized proceeding to production security design on
2026-12-03, following the returned Mythos AI review. All required
corrections are part of the design scope. This is a proposed production
architecture, not an implemented or activated approval service. See the
[requirements](remote-human-approval-first-release.md) and
[review record](remote-human-approval-security-review.md).

## Architecture decisions

| Concern | Selected first-release direction |
| --- | --- |
| Authentication | Existing bundled authorization server; separately authenticated human; user-verified passkey for each decision; no automatic fallback |
| Caller identity | Stable server-established identity of the authenticated client and granting principal; no reliance on display names; identities that cannot be established are ineligible |
| Reviewer permission | Explicit CLI-administered operator, caller, vault and operation designation, plus independently established read authorization |
| Browser operation scope | One existing regular UTF-8 note replacement, with complete before and actual post-policy after text; existing native mutation tools retain their normal gates |
| Deployment | One process; managed vaults only; independently enforced coordinated ownership; global and vault opt-in; no new listener or multi-instance coordination |
| Review content | Bounded volatile storage; never restore pending decisions from disk |
| Authority and audit | Durable identity and explicit grants, with mandatory auditable administrative and decision changes; application cache is not authoritative for grants |
| Decision | Deliberate human action for one immutable reviewed effect; no standing approval, transferable write permission or automatic approval |
| Execution | Original authorized caller and existing governed note-write path only; browser never executes a write |
| Compatibility | Native forms preferred when supported; independent navigation when available; explicit refusal when unsupported or incomplete |

Reviewing an own-agent request is permitted. Separate human verification
is mandatory even when the human and agent use the same computer. A
deployment that requires a different human must leave the feature disabled.

## Components and trust boundaries

These are responsibility boundaries, not proposed public API names.

| Component | Responsibility | Must not do |
| --- | --- | --- |
| Existing MCP dispatcher and authorization | Establish caller identity, enforce scope, vault binding, ACL, readonly and policy | Accept browser identity as caller permission |
| Governed note-write planning | Establish the eligible operation and actual policy-processed effect | Treat review availability as confirmation or expose unreadable content |
| Review text inspection | Validate bounded byte representation and provide inert display metadata | Open vault files or establish authorization |
| Review coordinator | Manage bounded private review lifecycle and current eligibility | Issue independent write privileges or restore approvals after restart |
| Identity and reviewer policy | Check browser identity, explicit grant and independent read authority | Infer approval permission from login or unbounded account settings |
| Browser presentation | Show the complete review, collect deliberate human decision using established authentication protections | Perform note writes, grant roles or interpret content as active code |
| Decision and audit service | Enforce reviewed-effect integrity, human verification and required audit consistency | Turn an incomplete, failed or uncertain decision into approval |
| Existing governed execution | Apply current authorization and note-write policy to the reviewed operation | Trust browser-supplied content or omit existing write safeguards |
| Transport adapter | Deliver supported interaction or safe status and recovery guidance | Treat URL navigation, client-side approval or status identifiers as authorization |

The review coordinator is not an alternate tool dispatcher. Existing note
handling and authorization remain the source of truth. In particular, the
existing `vault/hitl.ts`, `elicit.ts` and native request-state mechanisms
retain their current contracts; this work must not broaden them.

## Identity and authority domain

Use the bundled authorization server's durable identity lifecycle as the
authority domain for identifying operators and administering explicit
reviewer grants. `auth/as-account.ts`, `auth/as-operator-store.ts` and
`auth/as-session.ts` are relevant existing facilities. Their account bounds,
sessions and authentication establish only their existing rights; they do
not establish a reviewer role.

An eligible caller requires an authenticated, stable principal and client
identity that can be independently resolved at review time. Display both
the verified identity and a separately labeled unverified client name, if
available. An identity claim that does not have an authoritative mapping
is not eligible for the portal. The first release does not add synthetic
identities for anonymous or ambiguously authenticated clients.

An operator's read authorization must be established using the existing
vault and path permission policy, with an explicit mapping to an eligible
identity. If no sound mapping exists, that operator cannot review the note.
The lifecycle of authority must not depend on the cache database, and cache
reset must neither create grants nor recover previous decisions.
Administrative authority changes are auditable and take effect before
subsequent review, decision or execution. No browser self-service grant or
wildcard designation is supported.

Implementation must establish that the existing identity and ACL facilities
can represent this policy before any production review content is exposed.
If they cannot, the authorization model must be extended defensively or
the affected case excluded; it must not be simulated by display metadata.

## Review effect and presentation

The immutable review description represents the exact existing note target,
complete previous and resulting bytes, current operation and policy, and
authenticated request and reviewer context. The review must distinguish
policy-processed replacement content from original input. It does not
contain access credentials, unrelated note content, or pre-redaction values.

The write handler remains responsible for producing the actual effect from
the governed operation. The existing `vault/review-text.ts` helper is a
candidate for representation validation, not proof of file eligibility or
effect integrity. Preserve exact text and line endings; reject unsupported
or incomplete representations rather than truncating. The review UI shows
material invisible-character changes, accessible change navigation, full
before and after text, identity, scope, effect, and deadlines.

Any relevant change to the operation, file state, governing policy or
authority invalidates the review. Revalidate before displaying private
content, before accepting a human decision and before executing.

The owner selected managed vaults only for the first production release.
Ordinary Obsidian vaults can have external writers and remain on their
existing native and CLI approval paths. A participating managed vault
requires enforced, exclusive coordinated write ownership under the
deployment's service identity. A configuration assertion, directory mode
check or indexing leader lock by itself is not evidence of that ownership.
The supported deployment must isolate the writable vault from other
processes, exclude separately writable aliases and account for all
in-process writers. Administrators and the deployment isolation boundary
remain trusted. The governed write path must still revalidate the reviewed
effect just before committing it. Loss of ownership or inability to establish
the exact effect makes the operation ineligible for browser approval.

Existing `persistGovernedNote` and native/JavaScript atomic replacement
provide neither an exclusive writer deployment nor an atomic comparison
of prior bytes with replacement. No existing vault kind (`private`, `docs`
or `system`) implies managed write ownership. The indexing leader lock
coordinates reconciliation, not all vault writes. The deployment
implementation and acceptance evidence for managed ownership remain
required; no new enablement setting is sufficient on its own.

## Human interaction and lifecycle

Use the established browser authentication and private-response protections,
including user-verified passkeys, request authenticity, origin checks,
no-store responses, no framing, no referrer disclosure and production script
restrictions. Require fresh verification specific to the decision and its
reviewed effect. A login session alone is insufficient. Do not expose
decision authority through MCP tools or client-supplied affirmations.

The browser sees the following lifecycle. These statuses describe user
experience, not bearer credentials or new authorization interfaces.

| Status | Meaning | Permitted next outcome |
| --- | --- | --- |
| Awaiting review | No approval exists | Approved awaiting execution, declined, cancelled, expired, invalidated |
| Approved awaiting execution | Human review completed, execution not confirmed | Executing, refused, cancelled, expired, invalidated |
| Executing | Governed operation underway | Completed, refused before effect, outcome uncertain |
| Declined, cancelled, expired, invalidated | Terminal review outcome | None for this review |
| Completed, refused, outcome uncertain | Terminal execution outcome | None for this review |

The review has a maximum fifteen-minute lifetime. The execution window is
at most two minutes following approval, never extending the review deadline.
Restart, relevant revocation, feature disablement and loss of vault
participation invalidate outstanding reviews and decisions. Logout invalidates
a recorded approval and releases an undecided review to the operator's next
current session. No transition
from a terminal state restores approval. A completed review cannot cause
duplicate effects; neither interruption nor failure creates a retryable
approval.

For a stateless client, the operator completes the browser interaction
separately. The original caller must initiate the governed operation again
through the current authenticated tool interface; the portal does not
launch jobs on the caller's behalf. The correlation and decision-integrity
contract must preserve one reviewed effect and current authorization.
Do not rely on possession of a link or caller-controlled status identifier.
Never retry an uncertain write automatically.

## Data protection and audit consistency

Keep review content volatile and bounded. Durable records contain only
the minimum authorized administrative, decision and outcome audit data,
not before/after bodies, authentication material or usable approval state.
Use the durable authority lifecycle for grants and required audit evidence;
the application cache cannot bestow reviewer authority or supply approval
after restart.

The required audit event and decision must be consistent before reporting a
successful decision. Establish this guarantee within one authoritative
consistency domain, rather than depending on best-effort cross-database
logging. If required storage, identity or audit evidence is unavailable,
refuse the decision. Auditing eventual execution is distinct from auditing
human approval. If an effect may have occurred but reliable outcome
recording fails, report uncertainty, not success or a promise of no change.

Do not put private review content, before-content statistics, credentials
or raw authorization state in transport errors, log messages, URLs,
browser history or persistent browser storage. Return only caller-appropriate
status and existing permitted metadata. Restrict administrative audit access.

## Limits and availability

The initial engineering budgets are provisional until measured:

| Item | Initial bound |
| --- | --- |
| Complete text per version | 32 KiB |
| Outstanding reviews | Three per caller, ten per vault, fifty per process |
| Absolute review lifetime | Fifteen minutes |
| Post-decision execution window | Two minutes within the review deadline |
| Audit retention | At most thirty days, subject to required audit policy |
| Audit capacity | Ten thousand records, subject to measured storage budget |

Also require bounded request rate, decline cooldown, cleanup work and
browser rendering costs. Set their numeric limits using measured ordinary
workload requirements and accessible review testing before enabling the
feature. Exhaustion refuses new work. Required audit evidence must not be
evicted merely to allow another decision.

Approval frequency is a release requirement, not a reason to weaken
authorization. Preserve the existing confirmation predicate and prefer
supported native confirmation without layering a browser decision on top.
Keep ordinary authorized tool calls and status polling free of additional
human-verification prompts. Coalesce repeated delivery of an outstanding
review only after current authority and correlation checks; no renewed
deadline, extra approval, or automatic reopening of terminal requests.
Measure prompt counts and completion time on normal mixed workloads before
choosing final admission and cooldown budgets. Bounded change-set review
remains a separate follow-up, with no batch execution authority in this
release. See the first-release design's approval frequency requirements.

## Implementation sequence and release gates

1. Finish defensive presentation work: distinguish long native targets,
   preserve bounded exact text representation, add mandatory material-change
   notices and accessible navigation. Continue supporting existing forms.
2. Establish explicit reviewer authority and the stable caller/read
   identity mapping using the existing authorization model. Verify grant and
   revocation behavior independently of the browser UI.
3. Establish eligible governed note replacement and exact effect consistency.
   Prove that reviewed content is correct and private, including policy
   transformations and normal external edits.
4. Establish the private review lifecycle, decision integrity and audit
   consistency as one coordinated security boundary. No incomplete slice
   grants new write authority.
5. Integrate the authenticated UI and transport delivery only after the
   relevant authority, human verification and effect guarantees are present.
   Leave default configuration and unsupported operations unchanged.
6. Run ordinary end-to-end acceptance with disposable data, qualified
   implementation review, real human use and measured operational limits.
   Obtain separate activation authorization.

| Acceptance area | Required evidence |
| --- | --- |
| F1: human verification | A human completes fresh user-verified authentication for each deliberate decision; no completed verification means no approval |
| F2: authority | Explicit grants, independent read policy and grant revocation are enforced; other authenticated identities gain no review privilege |
| F3: effect integrity | Ordinary review and execution agree on exact before/after text and actual governing policy; changed effect requires new review |
| F4–F5: lifecycle | Correct terminal outcomes, bounded waiting, cleanup, no duplicate effect, and restart invalidation |
| F6–F8: browser | Verified identity presentation, complete accessible content, safe navigation, production private-response protections and server expiry |
| F9–F10: audit and privacy | Consistent decision audit, accurate outcome status, and caller-appropriate private-content handling |
| F11: native presentation | Long affected targets are distinguishable without disclosing note bodies |
| Compatibility | Native forms, CLI behavior, modern URL-capable and legacy stateless client observations, with explicit human decisions and no silent approval |
| Usability | Representative mixed workflows preserve existing prompt frequency, with one deliberate decision for each outstanding review and no duplicate prompts on ordinary retries |

The exact storage and consistency implementation, human verification
integration, authority mapping and governed write effect guarantees must
be verified against the code before any new decision-bearing flow is
enabled. Unsupported cases remain refused. Full CI and actual human
acceptance are separate from design and targeted tests.

## Implementation progress

The first server presentation increment is implemented. Native confirmation
forms retain a long target's visible beginning and end and identify omitted
content with a short digest. Bounded UTF-8 inspection supplies fixed notices
for BOM, mixed line endings and Unicode display controls in proposed
replacements, without note bodies. The new tests failed before these
changes and the subsequent targeted regression run passed 42 tests across
seven suites (88 not selected). Lint, type checking, boundary, comment
style, duplicate-export and test-duplication checks passed.

This addresses the native F11 presentation requirement and part of F7.
The complete browser comparison, independent reviewer authorization,
decision-bearing lifecycle, audit consistency, execution integration and
live portal acceptance remain unimplemented. The existing approval gate
and operation authority are unchanged.

The next increment adds durable administrative reviewer designations in
the bundled authorization server's database, through local `auth as
reviewers` CLI commands. The designation explicitly identifies an operator,
an existing active vault-bound OAuth grant, its caller subject and client,
and the supported tool. Account scope and vault bounds are checked when
adding a designation; no grant or account permissions are modified.
Repeated designation is idempotent, revocation retains its timestamp, and
new additions stop at the bounded administrative-history capacity.

These are administrative records only. A designation list is not a live
authorization report. The existing permission model, including independent
note read authorization, current-grant validity and exact effect binding,
must still be enforced by any future portal. No browser endpoint reads
these records, and no confirmation gate accepts them. The grant-specific
identity mapping is a narrower first-release direction than caller/client
identity alone.

Validation used disposable authorization databases and the actual CLI
parser and command dispatcher. The first test failed because the new
command was not recognized. The final selected account/CLI/migration run
passed 27 tests across five suites; the complete three directly changed
reviewer and migration suites passed 23 tests. Migration embedding,
manifest checks, lint, type checking, boundary and documentation checks
passed. No real deployment was migrated and no live designation was
created.

The HTTP authentication context now also provides an internal, optional
grant correlation for a verified bundled-AS identity with an explicit
vault matching the resolved authentication context. The lookup is read-only
and uses the recorded issued-access and grant metadata, current account
vault bounds and revocation state. It is not exposed as a tool response
or carried into background task snapshots. No token verification,
ordinary tool authorization or confirmation decision depends on it.

This correlation is not a credential, a current authorization decision,
or proof of human verification. The issued-access records have their own
retention window; a future portal must independently enforce current
authentication, reviewer authority, path read rights and effect integrity.
No review content or decision can be read or written through this addition.

The disposable real HTTP OAuth flow demonstrates exact grant correlation,
absence of identifiers in the ordinary read response, disappearance of the
correlation following grant revocation, and unchanged ordinary reads for
an unbound grant. The administration fixture now also covers multi-scope
grants. The selected regression run passed 22 tests in six suites (69
filtered out); after consolidating repeated fixture calls, the three
directly affected suites passed 12 selected tests. Lint, type checking,
boundary, task-context classification and test-duplication checks passed.
Independent reviewer read authority and the governed effect lifecycle
remain open.

The administrative designation now requires an explicit `--read-grant`
reference to a separate, active, vault-bound read grant belonging to the
designated operator, for the same resource. The initial mapping is
deliberately narrow: `read:notes` only and no persona. A designation cannot
silently change its read-grant reference. The read-only policy inspection
checks the current designation, both grants, account bounds and the
existing note read ACL using only that read scope. It does not establish
browser authentication, dispatch a read, or authorize a decision. Current
tool visibility, live human verification, and complete operation authority
still need their production integration. The migration is still unshipped;
its new administrative column was included in the regenerated migration.
The disposable CLI and database tests confirm the explicit mapping, read
path restrictions and revocation behavior (23 tests across the three
directly affected suites).

The governed note-write function now optionally rechecks the expected
readable note version before recording any snapshot or committing writes.
`write_note` supplies the version obtained during its existing preflight
only for callers with note read permission. A stale version is refused
without reporting a previous body or hash. A current version follows the
ordinary snapshot and reindex path. This is a defensive recheck, not an
atomic compare-and-replace or a byte-exact review representation. The
existing decoded-text hash is not evidence of lossless representation for
invalid UTF-8. The first version test failed before implementation; the
subsequent selected write, CAS and native-form run passed 32 tests. Managed
write ownership enforcement and exact bounded before/after capture remain
prerequisites for any new approval decisions.

The owner chose an isolated Linux container as the first supported managed
storage model. The [deployment candidate](../../deploy/managed-review.md)
uses a non-root service with read-only root and configuration, capability
dropping, and separate vault and private server-state volumes. The
administrative preflight inspects current container metadata and volume
attachments without inspecting credentials or file contents. Five focused
preflight tests passed. A live disposable split-volume fixture verified the
non-root writer and read-only observer: the observer could read the synthetic
note, not write it, and not see private state. The preflight passed. The current
server bundle booted offline with the same split-volume layout and read-only
configuration, returned health 200 and MCP 401 for an unauthenticated request.
This smoke used the JS fallback without the vector extension. No real vault
or deployment changed.

The preflight is not an ownership attestation or activation decision. Exact
bounded file representation, coordination of in-process write paths, current
operator authentication, decision/audit consistency and browser integration
still require implementation and acceptance. The management diagnostic has
no connection to confirmation redemption.

The vault I/O layer now provides a separate, internal bounded text review
read. It opens through the existing checked file-read path, passes complete
bytes to the strict UTF-8 inspector, preserves BOM and line endings, and
returns no partial text for oversized or malformed files. Both the JS
reader and a new Unix native primitive read at most 32 KiB plus one byte
for this operation. Older native binaries without the new primitive report
unavailability rather than using an unbounded read or downgrading to the
JS path. Ordinary note reads and writes retain their existing contracts.

The new filesystem tests first failed because the bounded review read did
not exist. The final focused run passed 42 tests across five server suites,
with three native cases skipped on Windows. The current native addon was
also compiled with pinned Rust 1.99.1 in a disposable Linux build, loaded
from the container image by Bun 1.4.4, and exercised via the server I/O
bundle. The smoke asserted that native I/O was active and checked exact
bytes, the 32 KiB boundary, oversized, empty and malformed text, and
ordinary reads. The isolated smoke ran without networking, with a
read-only root, no capabilities and a non-root service identity.

The review read remains an internal representation primitive, not a
content-access decision. No route or tool invokes it to disclose prior
content. Complete capture of the processed replacement, coordination of
all writers and current authority at capture, display, decision and
execution remain prerequisites. No new approval or redemption path is
enabled by this change.

The shared governed note writer now accepts an optional internal exact
replacement constraint. It binds the vault ID, root, relative path and
complete before/after text to a single existing Markdown note. It checks
the final post-policy text and a fresh bounded strict-UTF-8 read before
the effect marker or snapshot. Both versions must be bounded and the
replacement must round-trip through UTF-8 unchanged. The checked version
is also the snapshot source. An existing ordinary expected-version
constraint still applies independently. No directory creation is performed
for this exact-replacement path.

A mismatch is reported without returning either version or its hash.
Checks are additional storage-integrity preconditions only: no public
tool input, request context, browser endpoint or confirmation gate accepts
this record as authority. No ordinary caller supplies this constraint yet.
The initial regression failed on ordinary before/after changes; 12
exact-replacement cases now cover unchanged effects, changed target and
versions, current policy redaction, the byte ceiling, missing targets,
empty replacement, malformed proposed text and snapshot preservation.
The focused run passed 91 tests in seven suites, with six platform or
transport cases skipped. Lint, type checking, dependency boundaries,
comment and duplication gates passed.

A separate disposable Linux smoke used the compiled native reader and
writer, Bun's SQLite adapter and the governed persistence implementation.
It refused an ordinary revised note before any snapshot or effect mark,
then persisted the matching replacement byte-for-byte with one recovery
snapshot and the matching reindex request. Native I/O was explicitly
asserted active. This was a storage smoke test, not an authorized browser
decision or release-image acceptance test.

The exact check, snapshot and atomic replacement are synchronous in the
governed writer. This narrows the required coordination boundary, but
does not make a transactional compare-and-replace against an independent
writer. The initial deployment must enforce a single writer process and
account for every other mutation path. In particular, the note and
attachment primitives and batched/staged replacements, other note-producing
tools, generated-memory materialization, maintenance and configured
filesystem paths must be examined together. The regex worker is an
in-memory text scanner; its existence alone is not evidence of a second
filesystem writer. Git synchronization and externally launched
applications are separate processes and must be excluded from the managed
vault deployment. The [managed deployment checklist](../../deploy/managed-review.md)
records these as activation requirements, not capabilities established by
the current diagnostic.

The dedicated Compose template now opts into a startup configuration
restriction. The runtime checks the resolved configuration before opening
stores or constructing transports. It requires one vault at the dedicated
mount, a separate cache, the hardened profile, authenticated HTTP with the
bundled HTTPS issuer and resource, and revocable token IDs. It refuses raw
argument retention, live bridges and commands, OS launching, automatic
sessions, scheduled wiki generation, explicit custom provider modules and
configurations that do not disable runtime vault expansion and session
reruns. A checked configuration skeleton accompanies the template.
The Git-sync CLI refuses the marked deployment before starting its
supervisor. Non-participating deployments retain their existing behavior.

The 26 configuration and CLI tests include refusal cases, ordinary deployment
compatibility and the actual runtime entry. The focused run with runtime
cleanup and task-policy tests passed 67 tests. A disposable Linux server
bundle with the split volumes and bundled authorization server refused a
configuration with raw trace capture enabled, then booted with the
compatible configuration, returning health 200 and unauthenticated MCP
401. The authorization server remained unclaimed; this smoke used the
JavaScript fallback without vector or model assets. No review endpoint
or confirmation authority was enabled.

This restriction narrows the configuration surface but does not establish
runtime write ownership, account for every remaining writer, or replace
the separate managed deployment and lifecycle acceptance requirements.

The marked CLI now allows only serving, existing authentication administration,
and help/version/error reporting. Other one-shot operations are outside the
running managed service. This restriction applies at command dispatch; it does
not grant or prove filesystem exclusivity, and is not a replacement for the
trusted-host isolation contract.

The owner selected a native Linux lease as a mandatory marked-startup
prerequisite. The runtime now checks the existing canonical vault and cache
directories for distinct identities before opening stores. A native exclusive
advisory directory lease is held for the service process lifetime; acquisition
does not use the cache index-election lock, and is not released by a partial
shutdown or JavaScript garbage collection. There is no follower mode or
JavaScript fallback for marked startup. The lease alone does not exclude
non-participating writers or prove the host's storage configuration.

The Linux native build passed the focused directory-lease test. A disposable
non-root, network-isolated server bundle using the compiled addon refused
forced fallback startup and a concurrent marked service. The running service
remained healthy, and a subsequent process acquired the lease after shutdown.
Health returned 200 and unauthenticated MCP returned 401. This did not exercise
browser approval, a release image or a live vault.

The dedicated configuration also refuses the optional local Plur command and
Git-sync webhook. All ordinary unmarked entrypoints remain unchanged. Current
session traces live under the private cache (the legacy trace setting is for
reading and pruning older vault-resident JSONL files); this does not by itself
establish the privacy of imported legacy state. The first deployment requires
fresh dedicated state and separate import review.

The owner selected preservation of existing native mutation tools rather than
a single-operation allowlist. Browser review remains limited to one existing
note replacement; the existing native authorization and confirmation rules
remain in force for other operations. The independent-writer exclusions
remain mandatory.

Marked maintenance now excludes legacy vault trace directories while retaining
private cache trace retention and OAuth housekeeping. Legacy trace import
and cleanup belong to stopped-service provisioning. The first retention test
failed because both trace files were pruned. The final focused regression run
passed 65 tests in five suites, including ordinary deployment compatibility
and boot cleanup. Lint, type checking, boundary, config-threading and
comment-style checks passed.

### Remaining writer accounting

Keep the following classes in scope for coordinated storage acceptance:

| Writer class | Storage responsibility |
| --- | --- |
| Notes, links, tags and frontmatter | Existing checked note persistence, moves and deletion |
| Attachments and other document formats | Existing checked binary/text replacement and configured destination policy |
| Bulk operations and native wiki commits | Synchronous batch or individual commit sections, including rollback |
| Memory materialization and capture | Ordinary note persistence and memory-state consistency |
| Background work | Scheduled wiki generation excluded; cache housekeeping retained |
| Session traces | Current traces and their scheduled retention stay in private cache; legacy import reviewed separately |
| Host and child processes | Required host isolation and marked startup restrictions; no independent vault writer |

A representative ordinary regression run passed 14 selected cases in five
suites covering note creation, append, patch and move, attachment writes,
generated memory, canvas and kanban mutations (97 cases not selected). These
tests use ordinary tool fixtures, not a complete managed runtime. Writer
accounting, configured filesystem separation and exact effect integration
remain open. No test or deployment diagnostic alone confers browser review
authority.

Marked startup now checks the expected Linux mount namespace as an additional
layout precondition before acquiring the lease. It requires the read-only
root, parent and configuration mounts and separate writable vault and cache
mounts, without additional mounts inside the dedicated data tree. The
mount precondition is not a proof of host-side volume ownership.
Seven layout cases and a final focused 75-test regression passed. A fresh
disposable Linux bundle started in the supported configuration with
health 200, unauthenticated MCP 401 and a passing administrative preflight.
The trusted host contract and the remaining in-process writer and effect
checks continue to apply.

The internal requester identity now retains the verified OAuth resource
audience. The live grant correlation and the independent reviewer read
policy both require that same resource. This narrows eligibility for
future review operations without changing ordinary bearer verification,
scope decisions or native confirmation. The selected HTTP OAuth flow,
reviewer administration and key-purpose compatibility checks passed nine
tests (52 not selected). The tests first failed because the resource was
absent from the correlation and not included in the read-policy match.
Current client eligibility, browser authentication, exact governed effect
integration and decision verification remain required.

The governed writer now has a separate internal capture helper for an exact
existing-note replacement. Given a previously authorized readable version
and the final policy-processed proposed text, it produces a frozen record
only when the bounded current text matches the ordinary expected version.
Unsupported text and absent or revised notes produce no record. The helper
does not create notes, capture snapshots, reindex, or authorize access or
confirmation. The same replacement-text validation is used at persistence.
Five new capture cases cover immutable exact capture, ordinary revision,
missing note and unsupported replacement text. The final focused storage
regression passed 85 tests across eight suites, with three native reader
cases skipped on Windows. The ordinary authenticated transport still
cannot invoke this capture helper as a review capability. Integration with
live caller and reviewer policy remains necessary.

The ordinary `write_note` handler now shares an internal planning function
for target resolution, ACL and CAS checks, content policy and preflight.
The planner does not satisfy confirmation and must not be exposed as a
browser endpoint: ordinary planning may read the existing note without
the bounded review reader. The normal handler still requires its existing
confirmation and persists through the existing governed write path. A
focused planner and ordinary write regression passed 14 selected tests.

The authority-store migration chain now includes a minimal review event
history table. Its internal append operation retains only a separate
non-secret audit identifier, designation identifier, event and timestamp.
The table holds at most 115,200 events through the append operation (a full
30-day window at the highest single-vault admission rate),
refuses unavailable storage or full capacity, and has an explicit
30-day pruning operation. A normal database reopen retains history.
These are storage primitives, not decision records or authorization
evidence. They have no production decision caller or scheduled retention
integration yet. Admission must reserve sufficient audit capacity for
every accepted review's terminal outcome and execution uncertainty;
the lifecycle must enforce transition consistency and required durability
before any successful decision or effect can be reported. The final
focused audit, migration, designation and exact-write regression passed
46 tests across six suites, with lint, typechecking and migration
embedding checks passing.

Internal requester correlation now requires the request's persona to
match the recorded grant and its already-resolved scopes to remain
within the verified token, current grant and current account bounds.
Both the requester and independent reviewer read grant must also have
current local client registration evidence permitting their recorded
callback. Static clients, enabled dynamic registrations and unexpired
validated metadata-cache entries use the existing client lookup rules.
Review inspection does not refresh metadata, extend registration age,
authenticate the human, or grant access. If current local evidence is
unavailable, the review path is unavailable; ordinary OAuth flows remain
unchanged. Cached client metadata is evidence within its existing
freshness window, not a live check with the upstream client on every
review.

Focused tests establish live account-bound and callback rechecks during
real HTTP OAuth request correlation, independent reviewer registration
requirements, and read-only static, dynamic and cached client inspection.
The final selected OAuth, client registration, reviewer and persona
regression passed 23 tests across six suites (171 not selected).
Typechecking, lint, module boundaries and the comment ratchet passed.
Current browser authentication, live execution authority and exact
effect integration remain separate prerequisites.

Requester correlation also rechecks the verified AS signing key's
current registry eligibility and the original token validity bound.
It retains no bearer token. Real socket tests exercise ordinary key
rotation, the end of its grace period and the access-token expiry
boundary. These checks concern the original authenticated request,
not independent human decision authority.

The ownership guard also provides a separate positive check for the
configured managed vault root. An ordinary unmarked runtime, a different
root, or unavailable ownership evidence cannot satisfy that check. The
future review entry points must require it; the ordinary writer guard
continues to permit unmarked deployments.

Private replacement preparation now joins the existing governed-write
plan to the live internal requester correlation and independent reviewer
read-policy inspection. It is restricted to a confirmation-requiring
replacement of an existing readable note, with the original verified
vault-bound HTTP context and both note scopes. Preparation retains
immutable requester and designation identifiers plus the bounded exact
before and policy-processed after text. A request carrying native
confirmation state is ineligible for this preparation; native delivery
selection and terminal decision handling remain separate.

The helper has no production delivery or execution caller yet. A test
observer invokes it within the normal authorized write handler, using
disposable authority records and a trusted synthetic request context.
The ordinary handler still requires confirmation and leaves the existing
note unchanged. Tests establish final redacted text, private immutable
capture, revoked independent read grant, ordinary creation and write-only
behavior. The final focused preparation, planner and exact persistence
regression passed 22 tests across three suites, and lint, types, dependency
boundaries and exported-name checks passed. No review decision, human
authentication, managed ownership proof or new write permission is
established by preparation.

The managed ownership prerequisite now verifies the identity of the directory
held by the native lease. Marked startup captures the distinct canonical
vault and cache identities, installs a process-lifetime mount/identity check,
and the synchronous common storage mutation boundaries require that check.
Governed persistence checks before the snapshot and effect mark; staged
commits, directory creation, moves, removal, batch cleanup, trace appends,
and registration-time filesystem probes also check. This is not a claim of
continuous host attestation, or complete managed writer acceptance. Ordinary
unmarked deployments retain their existing storage and confirmation paths.

The Linux native lease exclusivity and directory-identity tests passed
(two selected cases). The local ownership, preparation and governed storage
regression passed 44 tests across six suites; the separate ordinary mutation,
attachment, batch, bulk, case-probe, exact persistence and runtime cleanup
regression passed 108 tests across seven suites. These are not a rebuilt
managed deployment acceptance or a full inventory execution test.

A subsequent disposable Linux rebuild included the current native addon
and configuration guard. Offline startup returned health 200 and
unauthenticated MCP 401, a second marked server using the same fixture
volumes was refused, and the first stayed healthy. This verifies the
startup/lease boundary, not all managed mutations or review execution.

The review audit append now reserves the remaining event budget in a write
transaction at initial admission. Four slots cover request, approval,
execution start and terminal outcome; early terminal events release unused
capacity. Transition history cannot serve as approval authority. Retention
prunes a complete terminal history thirty days after its terminal event,
rather than deleting part of an unfinished history. This conservative group
retention can retain initial events longer than thirty days; confirm the
retention policy before activation. An explicit exclusive-startup recovery
helper records unfinished reviews as invalidated and interrupted execution as
uncertain. It never reconstructs private decisions. The helper is not invoked
on ordinary authority database opens, including administrative CLI opens.

Private pending storage now admits only bounded copied preparation records
after the required audit append succeeds. It applies the provisional three
per requester, ten per vault and fifty per process limits and the fifteen
minute deadline. Expiry and explicit invalidation remove volatile records,
including when the audit outcome cannot be recorded; incomplete history is
retained for recovery. Tests exercise the deadline, all three capacity limits
with complete maximum-sized text, unavailable authority storage, and explicit
invalidation. The maximum admitted text payload is 3.125 MiB of UTF-8 bytes,
not a measured heap or browser rendering bound.
A backward clock observation is clamped to the latest time already seen, so
it neither extends a deadline nor discards pending records. The final focused pending, audit, preparation and migration
regression passed 39 tests across five suites.

The audit and pending stores have no production portal or execution caller.
The pending store now keeps at most fifty admission records containing only
requester, vault and original expiry. The provisional three/ten/fifty limits
also bound accepted admissions per rolling fifteen-minute window, even
when pending bodies are removed early. These are per-process admission
limits, not limits on all attempted requests, and are reset on restart.
Shutdown closes the store to further admissions; designation invalidation
removes matching pending records without affecting other designations.
Account invalidation removes pending records involving the affected account
as requester or reviewer, leaving unrelated reviews and the admission
budget intact. It uses the same terminal audit and challenge cleanup path.
The private invalidation methods do not yet receive live lifecycle events.
Rate and cooldown settings still require workload and accessibility review.

The marked service's transport startup now requires positive ownership of
its resolved vault root before recovering interrupted audit histories. The
service's OAuth connection requests and verifies SQLite WAL with
`synchronous = FULL` before recovery. Ordinary authority opens do not
recover histories or change their synchronization setting. Local tests
exercise the owned-service initialization and transport wiring with a
test ownership check, and reopen the on-disk authority store. This is not
a power-loss test or a rebuilt Linux managed-service acceptance run.

Marked transport wiring now owns one private review store on that same
connection. A provisional 15-second unreferenced timer performs expiry
and eligibility cleanup even without requests. OAuth housekeeping prunes
whole terminal histories at the existing retention threshold. Cleanup or
retention failure closes the private store with a fixed diagnostic;
shutdown and boot unwind stop the timer and invalidate live records before
closing the authority connection. Tests use a temporary on-disk authority
store and synthetic note, simulated ownership and a test clock to observe
shutdown invalidation, timed expiry and retention. No route or tool is
connected to this store. Timer cost under a real maximum workload remains
unmeasured.

The existing operator session guard now observes the same idle deadline as
browser session lookup. Private review ceremony preparation uses the existing
WebAuthn library to generate fresh user-verification-required options for
the designated operator's current session and enrolled credentials, rather
than the discoverable login ceremony. It refuses empty credential lists and
lists larger than the provisional limit of thirty-two. The challenge expires
no later than two minutes or the review's original deadline. Pending storage
keeps one outstanding challenge per immutable review, bound to the session,
intended decision, relying party and offered credentials. Expiry or
invalidation removes it, a new request from the bound session replaces an
unused one, and overlapping generation is refused. These options
are not registered as login challenges and do not record a human decision.
Private presentation now requires the current designated session, current
eligibility and the exact requested audit event. It returns the bounded
complete before/after text inspection, vault, path and original deadline.
The latest successful presentation binds the session beyond the challenge
lifetime. The same operator may present from another current session, which
ends the earlier ceremony; options must use the bound session. Ceremony preparation derives the relying
party from the correlated resource and checks the trusted party matches.
Cleanup rechecks current
session authority, including after challenge expiry: an ended session voids a
recorded approval and releases an undecided review. A local test exercises
ordinary logout after challenge expiry while an unrelated unbound review
retains its own deadline. This
does not authenticate a browser request or render a page.

Private assertion verification now uses the existing WebAuthn verifier with
the expected relying party, offered credentials and bound current session.
It rechecks the session, deadline and credential identity and counter
after asynchronous verification. The authority-store transaction helper
can compose a counter update with the mandatory audit append, rolling back
both if a check or append fails. The counter update rechecks its verified
credential snapshot and session. Neither the assertion result nor audit
metadata is an approval credential. Tests exercise an ordinary
cryptographic ceremony with a test authenticator, before/after verification
expiry, removed credentials and transactional rollback. They do not record
an actual human approval or establish a live review decision path.

Review policy inspection now also requires the requester's current grant
and account bounds to retain both note scopes. Administrative designations
remain metadata, and native confirmation remains available independently.
Private preparation now retains the original server-created requester
correlation callback, and pending admission and cleanup require its current
result to match all five immutable correlation fields. The HTTP callback is
constructed from copied verified claim metadata and effective scopes outside
the bearer-handling scope; the pending record does not retain a bearer or
request context. Cleanup invalidates records when the callback reports lost
authority or fails. This observes token lifetime, signing-key eligibility,
grant and account eligibility and local client registration through the
existing correlation helper. For a persona-bound requester it also resolves
the persona against the configured map retained by the HTTP transport,
intersects its scopes with the original verified token scopes, and requires
the original effective vault and exact scope set. This observes changes to
that map, not an independent configuration reload mechanism. Tool visibility,
path policy and full operation authority remain separate prerequisites; the
correlation callback is not a decision authority.

Private preparation also retains the independent reviewer read-policy
lookup, with copied caller identity and fixed designation, operator, root
and path. Pending admission and cleanup rerun it using the current store
time, including before and after asynchronous challenge preparation. The
lookup observes current local grant, account and client registration records.
Preparation now requires a trusted current vault policy resolver; on each
check it must resolve the original root and a writable ACL. The original
requester's copied effective scopes must still satisfy the normal read and
write path checks, and the independent reviewer read check uses the same
current ACL. The original requester correlation lookup remains required.
The resolver also supplies the current vault kind, registry and persona map.
Browser review requires a private-kind vault, a registered static-policy
write_note definition with an explicit target, and a listed verdict from
the shared visibility predicate for the original effective scopes and the
currently resolved persona. Hidden as well as disabled tools are excluded
from this private review path; native dispatch retains its existing
distinction between hidden and disabled tools. New dynamic policy, target
resolution or precheck requirements make this review path unavailable until
explicitly supported. This is an eligibility prerequisite, not a substitute
for the actual dispatch of the original operation.
The original planning step records an immutable snapshot of the effective
CAS requirement and memory-defense settings used during processing (mode
and PII scanning). A subsequent change to any of these settings invalidates
the private comparison even if its text has not changed. This avoids
retaining or re-scanning the raw proposal for background cleanup. A fresh
governed retry must still process its actual submitted content and compare
the full effect; a matching policy snapshot is not proof of that result.
The reviewer policy resolver now also requires current JWT mode, mandatory
JTI checking, an enabled bundled AS with the original HTTPS issuer and
matching resource, and uses the current AS client policy. The original HTTP
requester callback still retains its original AS configuration and persona
map. The vault policy resolver has no live runtime wiring yet. It does not
retain the request context or establish full
current operation authority. Ordinary preparation tests withdraw the requester,
reviewer or vault read/write policy, or change the write-processing settings,
vault kind, server/persona tool availability, or AS enablement, resource
or reader registration, and observe pending
invalidation, mandatory audit and an unchanged note. No browser decision is
made.

The managed exact-effect consistency helper now requires positive current
ownership of the server-resolved root, the same vault and normalized path,
the matching currently processed replacement, and the exact current bounded
note contents. It reuses the governed persistence comparison without writing
or returning note content. This is a point-in-time check after authorization
and content processing, not proof of those prerequisites, historical version
continuity, or permission to execute. The isolated test uses a temporary note
and test ownership check; no live decision path invokes it yet.

The private store now supports a note-scoped invalidation notification for
trusted writers using the server-resolved vault, canonical root and normalized
relative path. It discards matching comparisons and associated ceremony data,
records invalidation, and leaves unrelated reviews and rolling admission
budgets intact. This is a cleanup primitive, not a writer subscription;
the live mutation notification coverage, path identity and point-in-time
effect revalidation still require integration. It does not reopen a review
or grant a new approval.

Private pending admission now coalesces identical outstanding comparisons
after current requester and reviewer eligibility checks. It requires equality
of all five correlation fields, designated reviewer and operator, vault,
root, path and both complete text versions, and the original requested audit
event (or its exact approved successor) must still be current. The original record, ceremony data, audit
identity and absolute deadline remain unchanged. Repeated comparisons do
not consume additional accepted-admission capacity. This bounded comparison
is not execution idempotency or proof of identical operation arguments;
caller-facing status delivery, terminal retry handling, current full policy
and attempt-rate limits still require integration. No approval is reused.

The pending store now accepts explicit private requester cancellation after
expiry and eligibility cleanup. A trusted current requester lookup must
match the original five correlation fields. The review identifier alone is
not authority. Cancellation removes the comparison and ceremony state,
retains the rolling admission budget, and records one mandatory cancelled
audit event. Unfinished challenge preparation returns no options after
cancellation. Repeated cancellation of that record does not reopen it.
The actual authenticated transport, operator cancellation and client status
delivery remain outstanding; no completion or execution is implied.

The private decision completion path now consumes the bound decision
challenge before assertion verification, excludes overlapping ceremony
work, and rechecks pending identity, deadline and current eligibility after
verification. It commits the verified credential counter and terminal
declined audit event together on the authority connection, then discards
pending content and session state. A failed assertion records no decline;
a failed decision transaction cannot issue an approval. This path does not
grant execution authority. A synthetic in-memory cryptographic fixture
checks the counter, audit outcome, failed input and duplicate completion;
it is not evidence of a real human decision or live browser acceptance.

The shared verified decision path also records an approved event atomically
with the verified credential counter. An approved comparison is retained
privately with a deadline of two minutes or the original review deadline,
whichever is earlier. It cannot be presented or offered another decision
challenge, and duplicate pending admission preserves its existing record
and deadline. Cleanup, cancellation and invalidation still apply. Tests
exercise the two deadline boundaries with an in-memory fixture. There is no
execution interface or approval credential returned by this path.

The private requester status lookup requires the original five-field
correlation to match a trusted current caller, performs eligibility and
expiry cleanup, and checks the exact current audit event. It returns only
the active pending or approved state and its unmodified deadline. It
does not expose comparison content, create a review, or grant execution
authority. Terminal status retention and delivery remain unimplemented.

Private decline completion now suppresses identical comparison admission
for a provisional two minutes after the terminal event, including when
the original review deadline falls inside that interval. Only a process-
local keyed comparison identifier and deadline are retained, not the
declined text, session or assertion. The existing 50-admission rolling
15-minute bound limits this two-minute cooldown map to at most 100 entries
(admissions in the preceding 17 minutes). Cleanup removes elapsed entries;
shutdown clears the map and its key. The interval is not renewed by retries,
does not survive restart, and does not prevent other comparisons. A fresh
request after the interval still needs normal admission and an independent
decision. Synthetic tests cover early and near-deadline declines and both
sides of the cooldown boundary. Final timing, real status delivery and
attempt-rate budgets still require workload and human acceptance testing.

Private pending admission and cleanup now also require positive managed root
ownership and a bounded exact match of the current note's before text. The
check follows the existing requester and independent reviewer eligibility
checks and returns only a boolean. A changed or unavailable note invalidates
the pending comparison; it cannot renew an existing decision. A local file
fixture checks unchanged content, normal editing, fresh admission after
restoration, and ownership loss using simulated ownership. This is a
point-in-time baseline check, not historical continuity, native lease
acceptance, proposal reprocessing or full current path and operation policy.
Other lifecycle unit fixtures isolate the baseline reader. Full current
authorization before reading or presenting any note remains a release gate.

Full current operation and effect revalidation at each phase, authenticated
browser presentation, governed execution, measured deadlines and cooldown,
transport delivery and all live acceptance requirements remain open. No
browser route serves these options or records a decision.

### Integration and acceptance checkpoint

The private lifecycle is deliberately not a browser or mutation authority.
The unmounted read-only presentation adapter now uses the existing HTTPS
authorization-server browser session and purpose-bound form-token helpers
for an explicit same-origin POST. Its private store lookup requires current
requester and operator account labels from the authority database, plus
the current session, designated operator and existing eligibility checks.
The page labels the registered client identifier as coming from the verified
token, not as proof of a private client credential. It does not expose
grant, review, session or root identifiers. Every adapter response requests
no-store, no-referrer, no framing and a restrictive content policy with no
script or form submission. The renderer displays full bounded text as
escaped inert content with visible control and line-ending markers,
metadata notices and the absolute deadline. Read-only mode contains no
decision controls, and its stylesheet is not mounted.

The Hono presentation fixture uses a temporary authority database, a
synthetic caller and simulated baseline eligibility. It exercises the
current session, repeat presentation and logout, not live operation
authority. Renderer tests include maximum-size content and an empty note.
A static synthetic preview in the embedded browser showed the two text
sections and metadata in a narrow viewport; axe reported eight applicable
checks passing with zero violations and zero incomplete checks. That is
not human usability acceptance or proof of a production route.

The unmounted decision adapter now separates options and completion requests
by explicit choice and stage. Both require HTTPS issuer policy, same-origin
JSON POST, a current operator session and a form token bound to the review,
choice and stage. It uses the existing bounded request reader, provisionally
limiting each body to 64 KiB and ten seconds. Authenticated decision requests
share one process-local rolling one-minute budget: eight per review, 24 per
operator and 100 overall, with eight in-flight requests across the adapter.
Completed requests release the concurrency slot without renewing the attempt
budget. Regressing clocks refuse admission; long-running work retains its
slot beyond the rolling window. These are provisional limits, not measured
human timing or a network-edge rate limit.

The adapter delegates to the bound private ceremony and counter/audit
transaction. It returns WebAuthn options or a recorded decision status,
not a write credential. Fixed failure responses do not include note bodies,
assertions or internal identifiers. Test-only Hono routes exercise ordinary
cryptographic fixture approval and decline, the byte cap, no-store responses
and the exact review attempt boundary. Separate budget tests exercise all
three rolling caps, window expiry and the concurrency cap. The existing
HTTP body reader's deadline is reused, not independently measured here.

The unmounted presentation adapter now optionally generates a decision page
only after the same authenticated comparison lookup. It mints separate
session-bound form tokens for each choice and stage. The opaque review
handle and tokens are confined to page data and same-origin request
headers, not navigation URLs, persistent browser storage or visible text.
The decision-page content policy permits only same-origin scripts and
connections, without inline scripts, framing or form submission.
The embedded asset enables equally styled approve and decline controls
only in a secure supported HTTPS browser. It does not begin a passkey
ceremony on load, use conditional mediation, auto-retry or provide an
automatic fallback. An explicit choice invokes the ordinary WebAuthn
browser API; the server remains authoritative for verification and expiry.
The page disables both choices after initiation, stops waiting on expiry
or navigation, and distinguishes a confirmed decision from an unknown
submission outcome and actual note execution.

Local markup and Hono fixtures exercise both read-only and decision modes.
UI-only fixtures exercise supported and unsupported browser branches,
deliberate interaction, recorded status and uncertain submission status
without contacting an authenticator. The embedded browser opened a static
synthetic decision page in a narrow viewport, with the controls correctly
disabled outside HTTPS and the explanatory status visible. Axe reported
18 passing checks, zero violations and zero incomplete checks. Actual
HTTP ingress, asset and decision route mounting, reviewed navigation,
supported-browser passkey participation and live acceptance remain open.
No live passkey was used.

A private route bundle now joins the inbox, presentation, static assets
and decision adapter in one disposable Hono application. The authenticated
inbox lists only outstanding current reviews for the designated operator
and compatible browser session, without reading out comparison text or
binding a new session. Each listed review has a separate form token.
An explicit same-origin POST presents the comparison; the form body is
limited to 1 KiB and ten seconds. The review identifier travels in the
form body or decision header, not the URL. The original comparison and
decision checks still run at the store rather than trusting the inbox.
Navigation and decision requests have separate provisional rolling
budgets; these do not replace network ingress controls. The private bundle
has no production caller, MCP delivery, or execution authority.

Integrated HTTP fixtures now open the inbox, choose a comparison, load
both assets, obtain verification options and record either choice using
the existing synthetic authenticator. They check the form and JSON byte
caps, authentication, no-store headers, absence of comparison text in
the list, and removal from the inbox after the recorded decision.
The tests observe only requested and decision audit events, never an
execution event. Browser interaction with this new inbox, actual HTTPS
passkey acceptance and production middleware compatibility remain open.

The managed lifecycle now subscribes to synchronous mutation-target
notifications from the shared atomic write, staged commit, no-replace
move and hard-delete primitives. Notifications carry resolved paths
only, not note text. The store discards matching pending or recorded
approval state before the commit attempt, even for a same-content
replacement. Staging and discard alone do not invalidate a comparison,
and unrelated ordinary paths leave it intact. Native operations with
folder pins conservatively invalidate all outstanding reviews because
path alias correlation is not established. A failed commit attempt can
therefore invalidate a review even if it leaves the note unchanged.
An observer or audit failure closes the review store and detaches the
observer; ordinary already-authorized writes retain their prior result
semantics. Shutdown also detaches the observer.

The on-disk lifecycle fixture exercises actual temporary-file replacement,
staged discard and commit, move and deletion, as well as a simulated
observer failure. It checks immediate audit invalidation without waiting
for a cleanup tick, retention of the unrelated comparison, and continued
ordinary writing after review shutdown. These checks use simulated
managed ownership on Windows. They do not establish all writer coverage,
native pinned alias handling, or live managed Linux acceptance.

Private requester status now includes recorded decline, cancellation,
expiry and invalidation for two minutes after the corresponding audit
event. The retained record contains the opaque review and audit
identifiers, designation, state, timestamp and a process-keyed
correlation of the five requester identity fields. It contains no
comparison text, credential, browser session or callback. Status
requires an already authenticated current requester with matching
identity and the exact recorded audit event. The map is capped at 100
records, is not persisted, does not renew on polling, and is cleared
on shutdown. No new status endpoint or execution
permission is introduced. Local fixtures cover each terminal outcome,
the exact retention boundary, two full admission windows (100 records),
missing or different requester identity and shutdown. The original
review handle must not reopen a terminal review; the future transport
must use status rather than silently submit another operation.

The HTTP listener now constructs its private requester identity source
once, alongside the bearer verifier. Retained review correlation checks
the current runtime authorization settings against the listener's
original AS enablement, issuer, resource, authentication mode, token-age
limit, require-JTI setting and algorithm policy. If the settings differ,
correlation is unavailable rather than reinterpreting an old verified
identity under a changed verifier. For unchanged verifier policy the
current persona map and local client registration are consulted on each
lookup. No bearer token is retained or reverified. This is a check on
the in-memory listener configuration, not a configuration-file watcher,
hot-reload mechanism or complete operation authorization.
Disposable real-socket OAuth fixtures exercise original requester
correlation before and after ordinary policy changes; existing account,
registration, key rotation and expiry checks remain in place.

The managed runtime now supplies a private vault-policy lookup tied to
the open review lifecycle. It consults the existing vault registry,
compiled ACL, tool registry, runtime authentication and persona settings,
and the M1 memory-defense lookup. It refuses missing ownership, a
noncanonical or nonprivate vault, changed compiled configuration,
read-only ACL, and disagreement with the configured processing policy.
The lookup takes the retained note path, checks it with the registry's
folder-pin frame, declines pinned aliases, and requires a nonfolding
result from the per-path case probe as well as the registered case
setting. This is a conservative point-in-time check, not proof of
filesystem identity over the lifetime of a review.

The Windows lifecycle fixture verifies the lookup with simulated
ownership and a simulated nonfolding path probe, including refusal
when ownership is unavailable, path case behavior is unknown, the
vault or note type is ineligible, the ACL becomes read-only, CAS or
processing policy changes, or the lifecycle closes. Nine focused
suites passed (102 tests), including ordinary note dispatch and native
confirmation compatibility. Type checking, lint, dependency boundaries,
comment-style and test duplication checks passed. Actual managed Linux
path behavior has not been validated for this version.

Private preparation now chooses the administrative reviewer from the
server's OAuth database using the original verified caller correlation
(grant, account, client and vault). It requires exactly one active
designation for the operation; none or multiple matches make this
review path unavailable. The retained reviewer-policy check requires
that same unique designation on each lookup, alongside the existing
independent read-grant and path checks. This does not introduce a new
reviewer grant or grant any authority based on the designation alone.

The managed transport wiring now owns a private preparation callback
bound to its OAuth connection, current AS configuration, existing
vault-policy resolver and open review lifecycle. The on-disk lifecycle
fixture exercises the callback with a registered write tool, ordinary
write plan, synthetic authenticated caller context, simulated ownership
and case probe, and actual administrative designation and grant rows.
Preparation returns the exact comparison without changing the note or
creating an audit event; explicit fixture admission records the request.
The callback refuses preparation after shutdown. Normal dispatch
fixtures verify refusal for absent or ambiguous designations, and
invalidation when an additional designation appears while a review is
pending. Ten focused suites passed (105 tests); type checking, lint,
dependency boundaries, comment-style, test duplication and diff checks
passed after consolidating equivalent test assertions.

The normal M1 registration path now supports a private, optional
confirmation observer. The write handler invokes it only after the
existing native gate throws its confirmation-required error and the
request passes the shared initial review-candidate checks. It receives
the actual policy-processed plan from that dispatch, rather than running
the planner a second time. The callback's return value is ignored and
the original refusal is always rethrown, including when observation
fails. It is not called on ordinary successful writes or on ineligible
requests (including write-only, unverified, stdio and native confirmation
attempts), or when planning itself rejects the write. The observer is
not a decision, a new confirmation method, or a substitute for the
current caller and reviewer authorization checks in preparation.

Test-only registration uses the observer to invoke the managed runtime
preparation callback from the actual write dispatch. The fixture
still requires explicit admission, records no request during preparation
alone, and verifies the native refusal and unchanged note. No production
registration arms the observer. Eleven focused suites passed (195 tests,
three skipped), including native confirmation, ordinary write-policy
checks, write-only response behavior and tool metadata parity. Type
checking, lint, dependency boundaries, comment-style, test duplication,
facade parity, export surface, duplicate exports and diff checks passed.

The common MCP dispatch now derives a private, request-local review
delivery marker from the same availability decision as the native form.
Only a fresh HTTP `write_note` call with an existing confirmation codec
and unavailable native delivery can carry the marker. Continuations,
existing confirmation inputs, aborted calls and other tools are excluded.
The observer and private preparation both require the marker; it is
dropped from background task context. Neither the marker nor the
availability decision grants authorization.

Loopback tests cover five capability/delivery combinations on each of
the direct, triad and domain surfaces. Explicit form support and bare
modern elicitation retain the native input-required result; legacy
delivery, URL-only support and absent capabilities retain the existing
refusal and reason. All fifteen calls leave the note unchanged. These
use unauthenticated disposable fixtures and observe the marker, not
authenticated review admission. Separate preparation tests require the
marker and existing caller/reviewer policy. A request-local test checks
marker clearing for a continuation and another tool. Twelve focused
suites passed (184 tests, three skipped), including native cancellation,
task context classification, private lifecycle and metadata parity.
Type checking, lint, dependency boundaries, comment-style, test
duplication, facade parity, export surface, duplicate exports and diff
checks passed.

Private disclosure now additionally requires both ordinary `read_note`
and `write_note` to remain listed for the requester, and `read_note`
to remain listed for the independent read-only grant. This is a
conservative first-release restriction on private review, not a change
to normal dispatch or resources. Current global and persona read-tool
withdrawal invalidate pending data. The managed fixture registers the
actual read tool as well as the write tool.

The optional observer also fingerprints the original validated operation
using a process-local keyed SHA-256 digest of canonical parsed arguments
and the idempotency header. The original proposal is limited to 32 KiB
UTF-8, with bounded metadata and a 256 KiB serialized input limit for
this observation. The fingerprint is copied only into private prepared
and pending data; the unprocessed proposal is not retained there. No
fingerprint is included in the ordinary response, browser comparison,
or durable audit. The pending store coalesces matching operations with
identical comparisons without extending their deadlines. A different
operation with the same comparison is refused rather than returning the
existing handle or admitting a duplicate. Comparison-wide decline
cooldown remains unchanged. This fingerprint is neither a credential
nor an independent recalculation of the resulting effect.

Tests first demonstrated missing read-policy invalidation and incorrect
coalescing of different operation modes. The fixes passed, including
the original proposal boundary at 32,768 and 32,770 UTF-8 bytes.
Nineteen focused suites passed (217 tests, three skipped), and type
checking, lint, dependency boundaries, comment-style, test duplication,
facade parity, export surface, duplicate exports and diff checks passed.
The live requester retry, status, and execution path still needs its own
complete current authorization and effect verification.

The test-composed private route bundle now has an ingress budget ahead
of authentication and body reads. It includes navigation, decision
requests and the fixed assets: 48 admissions per source and 160 per
bundle per rolling minute, with at most 16 in flight. The default source
resolver uses the existing socket identity logic; future listener
integration must supply the configured trusted-proxy resolver. Unknown
sources share one bucket. Only keyed, process-local source identifiers
are retained, not addresses. The authenticated navigation and decision
budgets remain separate, narrower limits. Route mounting is single-use
per pending store; close refuses new requests, clears all three budgets
and the ingress key, and checks service availability during presentation
and decision processing. This does not replace closing the pending
store itself or prove that production listener shutdown is wired.

The initial route test observed an uncapped request after 48 admissions.
Final route tests cover the shared source and service limits, exact
minute boundary, occupied slots across the window, closed budgets, and
single-use mounting. The authenticated synthetic passkey fixture still
passes. Twenty-four focused suites passed (273 tests, three skipped).
The type-check failure in the new test was corrected and the affected
suite rerun; type checking, lint, dependency boundaries, comment-style,
test duplication, facade parity, export surface, duplicate exports and
diff checks passed.

The current server bundle was rebuilt and overlaid onto the previous
disposable Linux native fixture image, with no network or published
ports and fresh separate vault/cache volumes. Health returned 200,
unauthenticated MCP returned 401, the review route remained unmounted
(404), and the native ownership primitive was present. Concurrent
startup exited 1 while the first service remained healthy. The
disposable containers, volumes and overlay image were removed. This
is current-bundle startup evidence with the earlier native build, not
a fresh release-image build, authenticated mutation acceptance, or a
real human review.

The actual HTTP application factory now has an internal optional browser
composition. It shares the existing AS browser instance and configured
client-source resolver with the operator routes. It requires current JWT
mode, mandatory JTI checking, the original enabled HTTPS issuer and its
MCP resource, the same open authority database connection, an active
review lifecycle and the configured issuer host. The private route
bundle applies its own request budgets before the general OAuth body
guard. Application close closes the bundle. This is an internal
composition seam, not an enablement setting: normal runtime transport
wiring does not supply the option or arm the review observer.

An in-process HTTP application fixture demonstrates that the default
application has no review route, the explicitly composed application
accepts an existing synthetic AS operator session, the ordinary account
page remains available, and the review route refuses access when the
session, issuer host or active lifecycle requirement is not met.
Application close makes the route unavailable. The empty inbox creates
no audit event. The synthetic approve and decline fixtures now use the
same HTTP application composition with explicitly admitted comparisons.
They exercise both private body limits and the existing test authenticator
without executing a write. Fourteen focused suites passed (202 tests,
three skipped); type checking, lint, dependency boundaries, comment-style,
test duplication, facade parity, export surface, duplicate exports and diff
checks passed. Actual HTTPS socket/proxy acceptance has not been
established for this composition.

Listener startup now propagates Node bind errors as promise rejections.
HTTP startup closes its already composed application if binding fails,
and transport wiring unwinds opened listeners before closing the
authority stores if a later startup stage fails. Normal shutdown uses
the same memoized cleanup and attempts subsequent resource cleanup if
an earlier listener close fails.

The ordinary occupied-port test initially timed out with an unhandled
bind error; after the fix, the second listener rejected and the first
still responded over loopback. The application-composition fixture
initially returned 200 after a simulated bind failure and now returns
404. The partial-startup fixture initially observed no HTTP close after
a simulated metrics bind failure and now observes exactly one close.
Eighteen focused suites passed (160 tests, two skipped), including
governed persistence, boot unwind, private decision handling and native
confirmation. A test-only type error was corrected and its suite rerun.
Type checking, lint, dependency boundaries, comment-style, test
duplication, facade parity, export surface and duplicate exports passed.
These checks do not establish live admission, managed Linux HTTPS
acceptance or new write authority.

The internal HTTP composition now also provides a read-only requester
status route. It uses the same bearer verifier and current AS identity
source as MCP dispatch, requires both note scopes, and delegates to the
private store's exact current requester and audit checks. The opaque
handle is supplied in a request header, not in a URL. The response is
limited to status and its existing deadline or terminal timestamp.
Missing current authority produces the fixed unavailable response.
The status route shares the private response protections, ingress budget
and lifecycle availability checks, including rechecking availability
after asynchronous authentication. It does not create, extend, cancel
or execute a review.

A real loopback OAuth fixture obtains a normal vault-bound access token
with both note scopes through the existing authorization flow. It
explicitly admits a synthetic comparison using the observed current
requester correlation and simulated baseline eligibility. The first
status request failed with 404 before implementation. The final fixture
observes the unchanged pending deadline, the terminal cancelled status,
and unavailable responses without a bearer and after ordinary grant
revocation. It uses the configured issuer host over the disposable
loopback listener, not a real HTTPS proxy or live reviewer authority.
Fourteen focused suites passed (203 tests, three skipped). The test
duplication gate initially failed, then passed after consolidating
repeated OAuth test request construction; all 25 OAuth flow tests passed
again. Type checking, lint, dependency boundaries, comment-style,
facade parity, export surface, duplicate exports and diff checks passed.
The runtime remains unarmed. No MCP client receives a live review handle
or status delivery instruction, and polling limits remain provisional.

Production admission is still unwired. Native capability selection is
not evidence that a client actually displayed a prompt, nor proof of
end-to-end fallback deduplication. Full operation authority and
independent processed-effect checks must still be established before
allowing live disclosure. Existing native confirmation remains the only
active delivery path. Do not translate an approved status or audit row
into a native confirmation token. Terminal retry handling, runtime
integration, complete shutdown coverage and measured decision limits
remain release requirements.

### Exact storage postcondition and writer inventory update

The internal exact replacement constraint now additionally checks the
persisted bytes with the bounded, strict-text reader immediately after
the atomic write, before reindexing. An unavailable or differing result
is a fixed uncertainty error, not a pre-write CAS refusal. The existing
effect marker and recovery snapshot steps have already run at that
point, when configured. No normal caller is changed, and this check neither grants
confirmation nor records a completed browser execution.

A failing-first storage regression showed that an unavailable post-write
read previously reported success. It now confirms the uncertainty error,
the written bytes, one effect marker, one snapshot and no reindex call.
The final focused regression passed all 115 tests in 13 suites. Type
checking, lint, dependency boundaries, comment-style, test duplication,
facade parity, export surface, duplicate exports and diff checks passed.
The ten-pair fixture recorded 96.2 ms admission and 12.1 ms worst cleanup
in this run; it remains a Windows fixture, not a production heap or
workload measurement.

Further source accounting distinguishes the following storage boundaries:

| Area | Current evidence or restriction |
| --- | --- |
| Native note I/O | The inspected server native write, rename and unlink call sites are in `notes-io.ts`; native directory rollback is in `write-batch.ts`. Common ownership and mutation notification checks are already present. |
| Staging and directory preparation | Temporary staging, checked parent creation, case probes and batch rollback have scoped storage responsibilities. Include their cleanup and failure paths in acceptance. |
| Cache housekeeping | Current trace append and retention, search prefetch, index-exclusion state, experiential forgetting and Morgiana spool handling require private cache separation. |
| Independent maintenance | Git synchronization, runtime vault expansion, session reruns, live bridges and local command launching are excluded from the marked deployment. |
| Worker and provider execution | The regex worker processes supplied text. Local embedding can involve a child process; provider packages, model/cache paths, native dependencies and actual enabled provider lifecycle still need deployment-specific accounting. |

This is a partial source inventory, not a proof of all writer coverage.
Review resolved configuration, native dependencies, provider packages,
background tasks and ordinary authorized mutation calls on the actual
candidate deployment before acceptance.

The updated server bundle was rebuilt and exercised offline in a disposable
Linux overlay of the existing native image. The isolated non-root service
returned health 200, unauthenticated MCP POST 401 and inactive review 404.
Normal shutdown exited 0. The overlay, container and three private fixture
volumes were removed and their absence checked. An initial smoke used the
wrong HTTP method for the MCP request (405); the corrected POST smoke
passed. This is startup/shutdown evidence, not authenticated managed
mutation acceptance or a fresh release-image build.

### Managed browser runtime and authenticated Linux mutation smoke

The marked runtime now composes the existing private browser routes with
its own pending store and AS authority connection. This replaces the
previous test-only composition, but does not wire operation admission or
execution. Ordinary unmarked deployments do not mount the review bundle.
Current ownership is checked on browser access; losing it closes the
managed lifecycle immediately, rather than waiting for periodic cleanup.
The same lifecycle does not reopen after ownership becomes available again.

A new listener regression first failed at the authenticated managed inbox
(404 instead of 200). With composition wired, the ordinary listener
returned 404, the marked listener returned 200 for a fixture session
with an empty inbox and 404 without a session, and access was refused
after ownership loss, restoration and shutdown. No audit history was
created. This uses actual Node HTTP listeners with simulated managed
ownership. The broader run passed 177 tests in 15 suites (three skipped).

An offline Linux smoke rebuilt the server bundle and reused the current
native image base, with three private disposable volumes, UID 1000,
read-only root and configuration, dropped capabilities, no new privileges
and networking disabled. A disposable operator was provisioned using
the normal administrative command and authenticated with the normal
OAuth authorization-code and PKCE flow, static client registration,
explicit note ACL and a vault-bound persona. The authenticated browser
inbox returned 200 and was empty.

| Ordinary operation | Observed result |
| --- | --- |
| Create a new synthetic note | Success; exact disk bytes matched |
| Read that note | Success without confirmation |
| CAS append | Success; exact disk bytes matched |
| Read after append | Success without confirmation |
| Nonempty overwrite, client without form support | Native confirmation unavailable; bytes unchanged |
| Same overwrite, form-capable client | Native input required; bytes unchanged |

The six calls produced four successes and two confirmation requirements,
not human prompt measurements. No overwrite confirmation was answered
by the fixture. The browser inbox remained empty because live admission
is still unwired. Normal shutdown exited 0 and disposable resources were
removed. These are real authenticated MCP operations on Linux through
the existing governed dispatch and storage, not complete browser
execution, independent human acceptance, HTTPS reverse-proxy acceptance
or fresh release-image acceptance.

Authenticated operator sign-in and account pages now link to the review
inbox only when the mounted route bundle is currently available. Ordinary
deployments and inactive or closed review bundles omit the link. A
failing-first HTML response regression verified the missing navigation;
the completed check covers the signed-in and account pages and the
inactive and closed states. The focused authentication and review suite
passed all 98 tests in seven files. This is server-rendered navigation
validation, not a real browser or passkey acceptance result.

### Release gate handoff

These are acceptance requirements, not completed review findings. The
current working tree is an unactivated implementation candidate.

| Gate | Current evidence | Required before acceptance |
| --- | --- | --- |
| Production browser integration | Managed runtime route composition and ownership-based shutdown, authenticated empty inbox on Linux, conditional account navigation, synthetic AS sessions/decisions and requester status | Authenticated admission and live MCP handle/status delivery; actual HTTPS browser and trusted proxy; full browser decision and operation lifecycle |
| Governed execution | Exact replacement preconditions and storage postcondition, existing writer, current eligibility checks, private lifecycle and audit | Full current operation authorization and independently established effect at execution; authoritative single-use handling and accurate terminal outcomes through the existing governed operation; preserve native confirmation and ordinary tool policy |
| Managed deployment | Offline native startup/shutdown, authenticated ordinary note creation/read/append/confirmation requirements, storage fixtures and expanded partial writer inventory | Fresh release-image acceptance, complete enabled-writer accounting, authorized browser execution and representative workload measurements |
| Independent security review | Earlier design reviews and implementation regression evidence | Qualified reviewer of the complete implementation and deployment configuration; recorded scope and revision, findings, remediation and explicit disposition |
| Real human passkey acceptance | Synthetic authenticator and static accessibility preview | Actual participant completes both deliberate choices on supported HTTPS browser, verifies exact displayed content and result, records accessibility and elapsed time; mixed workload verifies prompt frequency |
| Activation | Managed routes composed; no live admission or execution; ordinary native approval remains unchanged | All preceding gates accepted and separate owner authorization |

For independent review, supply the exact candidate revision including all
new files, dependency and deployment configuration, the requirements and
security design, targeted regression results, native acceptance results
and the complete writer inventory. Keep the assessment defensive and
record the reviewer, scope, disposition and unresolved requirements.
An implementation author's checks or a prior design-only review do not
count as independent implementation acceptance.

For human acceptance, use a disposable vault containing only synthetic
notes, an independently authorized reviewer and a supported HTTPS browser.
The human, not automation, completes authentication and makes each
decision. Verify ordinary read and routine authorized writes do not add
prompts, native-capable clients continue their normal confirmation flow,
and the intended browser review shows the complete before/after text.
Record the ordinary approval and decline outcomes, compare final note
contents with the intended result, and record decision and execution
status separately. Include keyboard navigation, readable change notices,
elapsed review time and the number of prompts. Do not collect credentials,
assertions, session material or private note bodies in the handoff.
This procedure is pending a completed, independently reviewed integration;
the current test composition cannot establish its end-to-end result.

Local baseline observations on Windows, with disposable fixtures:

- Ordinary note dispatch: create, read, append and read succeeded without
  confirmation; a nonempty overwrite returned one confirmation requirement
  and left the note unchanged. This is five calls and one requirement, not
  a measurement of real browser or human prompts.
- Seventeen selected existing native delivery tests passed, including normal
  accept, decline, cancellation and unsupported capability behavior; 48 other
  cases were not selected in this run.
- A fresh targeted test process exercised ten 32-KiB before/after pairs in
  one temporary vault (640 KiB of comparison text), the per-vault maximum.
  Preparing and admitting all ten took 208.2 ms including the fixture writes;
  the slowest of twenty cleanup calls took 54.0 ms. This uses real bounded
  file reads, simulated ownership, fixture eligibility and an in-memory audit
  database. It is not the production Linux workload or a heap measurement.

Before activation, require the qualified security review, actual managed
Linux ownership and writer checks, an end-to-end supported and refused
client workflow with real current authorization, independent human passkey
decisions, accessibility, and mixed-workload prompt counts and elapsed
review time. No standing approval or automatic human-decision fallback is
approved. Real passkey participation and separate deployment authorization
are owner decisions; neither has occurred in these local tests.
