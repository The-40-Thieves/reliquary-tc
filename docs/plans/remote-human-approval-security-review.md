# Human security review packet

**Subject:** Vendor-independent MCP human confirmation

**Issue:** [#1641](https://github.com/The-40-Thieves/reliquary-tc/issues/1641)

**Status (2026-12-07):** Owner authorized progression to production security
design, following the AI review with required corrections, and then
authorized the build. A production browser approval service has been
implemented and ships switched off. It has not been enabled anywhere, and
the independent human assessment this packet exists to record has not
happened. The owner's direction did not waive it. The entries below marked
"implemented" describe what exists in the code, not an accepted control.

## Decision requested

Review whether the selected first-release requirements preserve current
authorization and informed human confirmation. Identify corrections and
any remaining security design work. A requirements-review decision is not
implementation acceptance, authorization to activate the feature, or
a security certification.

## Scope

- Single server instance, replacement of one existing plain-text note only,
  in a managed vault with independently enforced coordinated write ownership.
  This scope was selected by the owner after the initial review.
- Deployment and vault opt-in, separate human authentication, explicit
  operator authority, no standing or automated approval.
- An authorized operator may review requests from their own agent. This
  is not a two-person separation-of-duties system.
- Full authorized before-and-after text, actual post-policy proposal, bounded
  review lifetime, no surviving approval after process restart.
- Existing authorization, path permissions, native MCP forms, and CLI
  confirmation behavior remain independently enforced.

## Review materials

1. [First-release requirements](remote-human-approval-first-release.md):
   selected policy, authority matrix, lifecycle outcomes, privacy, provisional
   resource limits, UI requirements and acceptance evidence.
2. [Architecture and compatibility context](remote-human-approval.md):
   current behavior, limitations, delivery stages, and reconciled review
   findings.
3. [Synthetic browser prototype](remote-human-approval-prototype.html):
   local HTML, no network connection or authority. Open directly in a browser.
4. [Initial automated-review brief](remote-human-approval-review-brief.md):
   the common brief used for both independent requirements reviews.
5. Existing implementation under `packages/server/src/auth`,
   `packages/server/src/mcp` and `packages/server/src/vault`: relevant context
   for the qualified reviewer examining the real authorization design.
6. [Production security design](remote-human-approval-production-security.md):
   selected architecture, component boundaries and implementation acceptance.

## Security review checklist

Mark each item **Accepted**, **Changes required**, or **Open** and record
supporting evidence. No unchecked item may be treated as accepted.

| Area | Required review decision | Current evidence |
| --- | --- | --- |
| Authority | Approve explicit operator grants, independent caller and reviewer permissions, verified requester identity and revocation requirements | Reviewer designations implemented, administered from the CLI and tied to a vault, a requesting grant and a reviewing grant; requester identity taken from the access token; not reviewed; the vault binding a designation needs is set with `reliquary-tc auth as vaults set` before the grants are approved, also not reviewed |
| Effect integrity | Confirm complete review of the actual supported operation and preservation of current authorization | Implemented for single-note replacement and covered by automated tests; not reviewed |
| Lifecycle | Confirm expiry, cancellation, terminal refusal, restart behavior, consistency and reliable single-use behavior | Implemented and covered by automated tests; no cancellation control exists; not reviewed |
| Privacy | Confirm review visibility, transient content handling, audit minimization and cleanup | Pending reviews are held in process memory; audit rows carry an identifier, the designation, the event and a time; review routes implemented; not reviewed |
| Browser | Confirm fresh per-decision human verification, origin protections, safe complete display and accessible change navigation | Passkey assertion per decision implemented and exercised over HTTP with a software authenticator; not verified in a browser or by a human |
| Audit and availability | Confirm fail-closed decisions when audit or required services are unavailable; review retention and resource budgets | Implemented with the limits in the first-release design; not measured in production |
| Compatibility | Confirm no changes to existing authorization and that native forms and operator CLI remain supported | Selected local wire tests passed; with any of the three switches off, an end-to-end test finds callers answered identically to an ordinary deployment |

## Verified evidence and limitations

- The original compatibility and native-prompt changes passed 32 selected
  tests across seven suites. Subsequent bounded byte inspection and
  native-prompt changes added tests for exact UTF-8, line endings, empty
  replacements and the review size limit. The latest selected run passed
  38 tests across seven suites. Lint, type checking and relevant repository
  checks passed. Full CI has not run on this worktree.
- Claude Code 2.1.332 (Opus 5.5) and Codex CLI 0.172.0 both completed two
  rounds of design-only advisory reviews. The access tiers were not
  independently verified. Both recommended human review before security
  sign-off. Neither inspected a live service or approved deployment.
- The synthetic prototype was exercised in a browser for text comparison,
  keyboard navigation, decision feedback and expiry. Automated accessibility
  checks reported 22 passes and zero violations; there were no runtime
  errors. This is not a WCAG certification or real permission test.
- Earlier disposable-vault client observations showed a real native-form
  approval in Claude Code and refusal in Codex. They do not establish
  cross-vendor browser compatibility.
- On 2026-12-07 an automated end-to-end test of the built flow passed on
  Windows: server started from a config file, tokens from the built-in
  authorization server, overwrite over a real socket, approval through the
  browser routes with a software passkey, write on the identical resend,
  and the audit reading requested, approved, execution started, execution
  completed. It replaces the write-ownership lease, the fixed data paths
  and, off Linux, the filesystem case check, and it binds the operator
  account to the vault with a direct database update. It is not evidence
  from a real client, a real browser or a human reviewer. The
  [parent design](remote-human-approval.md#evidence-still-missing) lists
  what is still missing.

## Human reviewer response

The user returned an additional AI security architecture review with the
disposition **Ready with required design corrections**. The review reported
112 passing and 10 skipped tests across six changed suites; its test selection
differs from the earlier local selection. These are reviewer-reported results,
not a new local run or a completed human review.

### Review finding reconciliation

| Finding | Required correction | Status |
| --- | --- | --- |
| F1 High | Fresh review-specific human verification, not session age alone | Implemented as a passkey assertion for each decision; not reviewed |
| F2 High | Explicit scoped reviewer grants and independent read authority | Durable CLI-administered designation records implemented; runtime caller identity taken from the access token; a designation requires a read-only reviewing grant on the vault; not reviewed |
| F3 High | Complete actual effect integrity under current policy and authorization | Implemented; not reviewed |
| F4 Medium | Single-use portal lifecycle, restart invalidation, no decision reuse | Implemented; restart invalidation shown by the end-to-end test; not reviewed |
| F5 Medium | Short execution window, request rate bounds and decline cooldown | Implemented: two-minute execution window, two-minute decline cooldown, 20 preparations per caller per minute; limits and usability unvalidated |
| F6 Medium | Verified requester identity, labeled unverified names and non-authorizing navigation | Portal implemented; opening the review link decides nothing; identity labelling on the page not rechecked on 2026-12-07 |
| F7 Medium | Mandatory material-change flags, accessible change navigation and balanced controls | Native replacement flags implemented; review page implemented; its presentation was not rechecked against this finding on 2026-12-07 |
| F8 Medium | Production browser protections and server-authoritative expiry | Review page responses forbid framing, caching and referrers and restrict scripts to the server's own; expiry is decided by the server; not verified in a browser |
| F9 Medium | Consistent decision and required audit recording, distinct outcome reporting | Implemented: a decision is recorded with its audit event; not reviewed |
| F10 Medium | Current review validity and privacy-preserving status reports | Implemented: a caller is told only about its own request, and a second caller sending the same change is told nothing; not reviewed |
| F11 Low | Distinguishable bounded long-target presentation in native prompts | Head/tail, omission label and digest prefix implemented and tested |

The updated [first-release requirements](remote-human-approval-first-release.md)
incorporate these corrections and list the remaining decisions. The three
High findings required explicit review before portal implementation. The
portal was implemented on the owner's direction without that review, so the
review is now a condition of turning it on. Neither this reconciliation nor
the returned AI disposition is human acceptance.

### Owner direction (2026-12-03)

The owner accepted the returned Mythos AI review as the basis for moving
forward to production security design, with its required corrections.
This records the user's direction to proceed, not a separate qualified
human security assessment or implementation acceptance. The production
design must address the findings and preserve current approval safeguards.
Activation remains a separate decision.

### Independent human assessment record

| Field | Reviewer entry |
| --- | --- |
| Reviewer and role | |
| Date and revision reviewed | |
| Requirements disposition (accept / changes required / defer) | |
| Required design corrections and remaining decisions | |
| Evidence required before implementation acceptance | |
| Further independent review required | |

**Later release gate:** separately review the implemented authority,
operation-review and decision-integrity controls. Verify normal and refused
outcomes with disposable data, resource limits, accessible human review,
and representative current MCP clients. Record implementation acceptance
and activation authorization separately. Until then the existing approval
paths remain in place and the browser service remains switched off.
