# Remote human approval: proposed design for review

Refs [#1641](https://github.com/The-40-Thieves/reliquary-tc/issues/1641).

Status (2026-12-07): the first-release flow described here is built and ships
switched off. Turning it on is a separate step that follows an independent
security review, and that review has not happened. The owner's direction
authorized the build; it did not waive the review. Nothing in this document
is a security sign-off. See [What was built](#what-was-built) for the
switches, [Delivery stages](#delivery-stages) for what remains, and the
[first-release design](remote-human-approval-first-release.md) for the
decisions taken during the build and the known properties of the result.

## Decision and scope

Keep the existing tool authorization and human-in-the-loop policy. Make the
human interaction independent of any particular MCP host. Preserve the native
form experience where it works. The proposed first browser interface is
opt-in, for authenticated server operators, using the existing bundled
authorization server's browser identity. Do not treat an MCP access token,
an OAuth connection consent, a model's statement or permission to open a URL
as approval of a write.

The existing browser login, passkey and session facilities are candidates for
reuse, not evidence that operation approval is already implemented. For the
first release, use explicit operator authorization for the vaults where browser
review is enabled. A server operator's login alone must not imply authority
over every vault. An individual-user approval service for deployments with
shared operators or external identity providers needs its own identity mapping
and authorization decision; it is not part of the first release.

## Compatibility

The [current revision](https://modelcontextprotocol.io/specification/versioning)
is 2026-07-28. [Form and URL elicitation](https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation)
are optional advertised capabilities. The next revision is targeted for
March 2027, not a prerequisite for this work.

The [SDK migration guide](https://ts.sdk.modelcontextprotocol.io/v2/migration/support-2026-07-28)
states that the legacy stateless HTTP path cannot deliver the native
server-to-client round trip. A sessionful adapter is not the general solution.
The [Codex 0.173.0 source](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/features/src/lib.rs)
still marks its modern protocol support under development and off by default.
Retest the released client rather than assuming an upgrade resolves the issue.
The client guide separates actual observations from protocol support.

## Required security properties

- Default off; no new public listener or approval route when disabled. No
  feature rollout until reviewed.
- A separately authenticated human, with explicit authority for the request's
  vault and caller, must see and approve the specific proposed effect.
- Pending requests alone do not authorize anything. The operation's identity,
  target, parameters and relevant state must be bound to the decision, with
  expiry, atomic single-use enforcement and current authorization checks.
- Decline is terminal for the request. Dismissal, expiry, stale state, uncertain
  identity, storage failure and interrupted review must leave the write refused.
- Do not allow an MCP tool, model, browser navigation, link possession or
  client-side tool approval to complete the human authorization.
- Limit pending state lifetime and size. Avoid disclosing private vault
  information to unrelated operators or retaining raw approval data in logs.
  Record a minimal audit trail of the human decision and the resulting operation.
- Existing token and native form behavior must not be weakened. In particular,
  the documented replay window for current modern request state is a separate
  limitation, not a single-use guarantee for the new mechanism.

## Review findings

The current browser session and account-bounds facilities can help authenticate
and constrain operator access. They are not by themselves an operation approval
service. The current pending-request records in the cache database contain
binding information, but do not contain the exact operation preview a human
would need. A separate, complete review record and an authorization design
that accounts for the different identity and cache database lifecycles are
required. No browser decision should be authorized solely by a matching
existing pending-request digest.

The existing native confirmation prompt now identifies the effect vault as
well as the target, when available. This is a presentation improvement, not
the full operation review record required for the proposed portal.

For note overwrites the existing form also labels the replacement effect and
reports the proposed UTF-8 byte count after content policy processing. Neither
the current note nor the replacement body is included in the form. This is a
bounded summary, not evidence that the human has reviewed the exact content.
The future review interface must source the reviewed effect after processing,
not simply display the original tool arguments. In particular, content
redaction can change the final bytes to be written.

Until the new review and authorization design can be implemented and tested
as a whole, retain the current human-controlled approval paths. The portal
must not be exposed by merely adding a browser wrapper around token issuance.

## What was built

The mechanism is called managed review in the code and configuration. It
covers one operation: an overwrite of an existing note through `write_note`,
requested over HTTP by a caller holding a token from the server's own
authorization server. Every other operation keeps its existing confirmation
path.

Three switches must all be on, and each is off by default:

- the process environment marker `RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT`
  set to `1`;
- the deployment key `managedReview.enabled` at the root of the config;
- the vault key `vaults[].managedReview.enabled` on the participating vault.

With the marker set, startup also checks the deployment against a fixed
template (hardened security profile, fixed data paths, one vault) and takes
an exclusive write-ownership lease on the vault that needs the Linux native
addon. Review is offered for a path only where the filesystem distinguishes
case. A deployment that does not meet these conditions does not start in
managed mode.

An automated end-to-end test
(`packages/server/test/managed-review-e2e.test.ts`) starts the server from a
config file through the production composition root, obtains real tokens
from the built-in authorization server, sends the overwrite over a real
socket, approves through the browser routes with a passkey, and resends the
identical call. With any one of the three switches off, the three callers in
that test are answered byte for byte as an ordinary deployment answers them
and no review is recorded. What that test stands in for, and what it cannot
show, is listed under [Release acceptance](#release-acceptance).

## Delivery stages

1. Compatibility diagnostics and current client evidence. Refusals remain
   refusals; report what the server observed, rather than infer what a vendor
   supports. Done for the clients named in this document; see the client
   guide.
2. Review the operator identity model, threat model, storage lifetime, approval
   UI, failure handling and consent semantics before implementing the portal.
   AI reviews and the owner's direction happened; an independent human
   security review did not. The portal was implemented on the owner's
   direction without it, which is why it ships switched off.
3. Implement the isolated portal behind explicit configuration, with
   independently verified review and existing authorization policy preserved.
   Implemented behind the three switches above. "Independently verified" is
   not met: verification so far is the project's own automated tests.
4. Integrate standard URL elicitation for clients that advertise support;
   navigation consent alone is not approval. Other clients can direct the
   operator to the independent review interface. Implemented: a client that
   declares URL prompts is shown the review page as a link prompt, and a
   client that declares no prompts is given the review page address in the
   refusal text. Answering or dismissing the link prompt decides nothing.
5. Validate representative interactive clients and API connectors with actual
   human review, using disposable vaults. MCP Apps may be an optional UI
   enhancement, not a required security boundary. Not done. No real
   interactive client and no human reviewer has used the built flow.

## Release acceptance

Before enabling the new mechanism, demonstrate normal approve and refuse
outcomes, cancellation, expiry, state changes, concurrent decisions, restart and
storage failure behavior, vault/caller isolation, and preservation of scope and
path permissions. A real human must use the configured browser interface in an
isolated test. Test the existing form and CLI routes unchanged. Document exact
client versions, observed protocol/capabilities and results without capturing
secrets, note contents or approval state.

### Evidence still missing

- A real interactive MCP client and a real human reviewer on a disposable
  vault (delivery stage 5). The end-to-end test builds its JSON-RPC requests
  by hand and approves with a software authenticator, not a browser.
- A run on the deployment's own platform. The end-to-end test replaces the
  write-ownership lease (Linux native addon and mount layout) with a direct
  install of what the lease installs, replaces the fixed data paths with
  temporary directories, and on Windows and macOS replaces the filesystem
  case check. It was written and first run on Windows.
- TLS and a reverse proxy. The test speaks plain HTTP to the listener with
  the host header a proxy would forward.
- Provisioning by a human on a real host. Designating a reviewer needs the
  requesting and reviewing grants to be bound to the vault. The sequence is
  now product commands only: set the password, set the account's allowed
  vault (`reliquary-tc auth as vaults set`), approve the two grants in the
  browser, add the designation. The end-to-end test runs those commands in
  that order, but in its own process and with a software authenticator; no
  operator has yet done it from a shell and a browser. See the first-release
  design.
- Decline, expiry, concurrent decisions and storage failure through the
  whole stack. These are covered by narrower suites that build the caller
  context or the wiring by hand; the end-to-end test covers approval, the
  three negative controls, a second caller, and shutdown with restart.
- Accessibility with a human and assistive technology, and measured
  resource use at the bounds.

### Review and release checklist

The first browser release is limited to explicitly authorized operators and
operation types for which the actual proposed effect can be reviewed. Other
operations continue to use the existing approval mechanisms. Do not silently
fall back to a less informative browser review for an unsupported operation.

| Requirement | Evidence required before enabling | Current status |
| --- | --- | --- |
| Operator identity and authority | Reviewed policy distinguishing authentication, vault read access and authority to approve a particular caller's operation; explicit opt-in | Implemented as reviewer designations administered from the CLI and off by default; not independently reviewed; the vault binding a designation needs is set with `reliquary-tc auth as vaults set`, also not independently reviewed |
| Informed human review | Actual effect shown safely as inert content, including relevant changes after content policy processing; no disclosure beyond the reviewer's authority | Review page implemented and covered by automated tests; no human has reviewed a real change with it |
| Review lifecycle | Reviewed bounded storage, retention, revocation, expiry and restart behavior; no write on an incomplete decision | Implemented and covered by automated tests; not independently reviewed |
| Decision integrity | Human decision applies only to the actual reviewed effect; current authorization and state are checked before execution; concurrency and failure handling independently reviewed | Implemented and covered by automated tests; not independently reviewed |
| Browser safety | Session and origin protections, clear identity and decision controls, private responses, and accessible review UI verified in a browser | Implemented; exercised over HTTP by automated tests with a software authenticator; not verified in a browser or by a human |
| Native URL elicitation | Advertised capabilities respected; navigation is distinct from a decision; unsupported clients retain an explicit refusal | Implemented and covered by automated tests; no real client has been shown the link prompt |
| Existing compatibility | Ordinary approvals and cancellations work on supported paths; unsupported native delivery remains refused with useful diagnostics | Targeted local wire tests passed; with any switch off the end-to-end test finds the answers identical to an ordinary deployment |
| Live interoperability | Human-approved and human-refused operations on disposable data using representative current clients; precise client and protocol evidence | Earlier native Claude Code success and Codex refusal only; no evidence for the built flow with a real client or a human |

The identity, review-record and decision-integrity requirements are release
blockers, not optional enhancements. Have the design reviewed independently
before enabling any new authority to approve operations. The reviewer should
also establish how private content is protected during review, retention and
recovery. A successful login, a working UI, or passing presentation tests do
not establish that the new mechanism preserves the existing authorization
policy.

## Independent requirements reviews (2026-12-03)

The same [design-only brief](remote-human-approval-review-brief.md) was
submitted to two independently run local clients in an isolated working
directory. Claude Code 2.1.332 reported Claude Opus 5.5; Codex CLI 0.172.0
returned a completed review without identifying its exact model in the
response. Both exited successfully. The entitlement or access tier serving
either response was not independently verified. No repository source,
private vault content or credentials were included in the review brief.
Neither reviewer inspected a running application or implemented a change.

Both reviews agree that the requirements are sound enough to proceed to
detailed design, but not to authorize implementation or activation.
Their common priorities are explicit reviewer authority, accurate review of
the policy-processed effect, decision integrity, fail-closed lifecycle
handling, and content privacy. Neither output is a security certification.

### Selected first-release scope

- Single-note replacement only. Defer creation, deletion, moves, renames,
  batch operations, attachments and binary content.
- One server instance initially. Pending reviews do not survive a restart.
- Explicit opt-in per vault, narrow reviewer authority, fresh human decision
  for each operation. No delegation, standing approvals or approval bundles.
- Short, bounded review lifetime and complete content within a reviewed
  size limit. Requests outside these bounds are not supported by the portal.
- Minimal notifications and audit metadata without note bodies or credentials.
- Continue the existing confirmation mechanisms for unsupported operations.
  Do not silently substitute a less informative approval path for an
  abandoned or refused browser review.

An explicitly authorized operator may personally review operations requested
by their own agent. The human and agent authenticate independently, and no
standing or automated approval is allowed. The selected scope is documented
in the [first-release design](remote-human-approval-first-release.md), which
includes the proposed authority matrix, review mockup, lifecycle, privacy
requirements, operating bounds and release evidence.

### Open design decisions

These were written as conditions to meet before implementation. The build
went ahead on the owner's direction, so the third column records where each
one stands. "Not reviewed" means no independent human security review.

| Decision | Evidence expected before implementation | State after the build |
| --- | --- | --- |
| Authority | Reviewed implementation of explicit roles, scope, grant and revocation rules; own-agent human review policy selected | Decided and built; not reviewed |
| Complete review | Definition of the actual effect for supported operations, privacy rules, content limits and an accessible review mockup | Decided and built for single-note replacement up to 32 KiB; not reviewed |
| Lifecycle | Reviewed states, retention and invalidation rules, including cancellation, timeout, logout, revocation and restart | Decided and built; the owner's 2026-12-06 decisions are in the first-release design; not reviewed |
| Execution | Reviewed preservation of current authorization, consistency of the reviewed effect and reliable single-use behavior | Decided and built: the caller resends the identical call; not reviewed |
| Operations | Bounded outstanding requests, data inventory, audit and cleanup policy, disablement behavior | Built with the bounds listed in the first-release design; not measured in production; not reviewed |
| Human validation | Separate implementation verification and actual human usability testing, including recognition of material changes | Open |

Claude additionally recommended explicit limits on request volume and clear
visibility of policy transformations, and emphasized recent authentication,
privacy-preserving status feedback, accessibility and response cache controls.
Codex emphasized an authority matrix, an explicit record lifecycle, a data
inventory and a failure-handling matrix as separate design sign-off artifacts.
These are compatible recommendations, not conflicting approvals.

The first-release design is a proposal for human review. The remaining
decisions and implementation acceptance criteria still require review;
successful AI responses do not constitute independent human authorization.

The follow-up reviews of the first-release requirements agreed that the
document was ready to take to a human security reviewer, with remaining
product-level clarifications. The linked design records the refinements,
including expiry for uncompleted approvals and accessible review timing.
Use the [human security review packet](remote-human-approval-security-review.md)
to record the reviewer's decisions and outstanding evidence.

A subsequent user-supplied AI security architecture review identified three
high-priority design requirements: fresh review-specific human verification,
explicit reviewer authority with independent read authorization, and integrity
of the complete actual effect under the current governing policy. The
first-release requirements now incorporate these and the associated lifecycle,
presentation, audit and privacy corrections. See the review packet for the
finding reconciliation. The owner authorized proceeding to the
[production security design](remote-human-approval-production-security.md)
with those corrections. The production implementation followed and is
described under [What was built](#what-was-built). Activation remains
outstanding, as does the independent security assessment; owner direction is
not one.

No deployment or cross-vendor success is implied by this proposal.
