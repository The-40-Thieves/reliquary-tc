# Human security review packet

**Subject:** Vendor-independent MCP human confirmation

**Issue:** [#1641](https://github.com/The-40-Thieves/reliquary-tc/issues/1641)

**Status:** Owner authorized progression to production security design,
following the AI review with required corrections. No production browser
approval service has been implemented or enabled.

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
| Authority | Approve explicit operator grants, independent caller and reviewer permissions, verified requester identity and revocation requirements | Narrow administrative grant proposed; actual identity mapping and authority design unresolved |
| Effect integrity | Confirm complete review of the actual supported operation and preservation of current authorization | Bounded byte inspector, native summary, and synthetic presentation tested; complete production operation representation unresolved |
| Lifecycle | Confirm expiry, cancellation, terminal refusal, restart behavior, consistency and reliable single-use behavior | Required outcomes documented; production lifecycle not implemented |
| Privacy | Confirm review visibility, transient content handling, audit minimization and cleanup | Requirements documented; no production content store or route |
| Browser | Confirm fresh per-decision human verification, origin protections, safe complete display and accessible change navigation | User-verified passkey requirement proposed; synthetic UI only; no production authentication integration |
| Audit and availability | Confirm fail-closed decisions when audit or required services are unavailable; review retention and resource budgets | Proposed limits and failure outcomes documented; not measured in production |
| Compatibility | Confirm no changes to existing authorization and that native forms and operator CLI remain supported | Selected local wire tests passed; no new browser or URL approval mechanism |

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

## Human reviewer response

The user returned an additional AI security architecture review with the
disposition **Ready with required design corrections**. The review reported
112 passing and 10 skipped tests across six changed suites; its test selection
differs from the earlier local selection. These are reviewer-reported results,
not a new local run or a completed human review.

### Review finding reconciliation

| Finding | Required correction | Status |
| --- | --- | --- |
| F1 High | Fresh review-specific human verification, not session age alone | Requirement revised; authentication design open |
| F2 High | Explicit scoped reviewer grants and independent read authority | Durable CLI-administered designation records implemented; runtime identity and independent path-read policy open |
| F3 High | Complete actual effect integrity under current policy and authorization | Requirement revised; production record and consistency open |
| F4 Medium | Single-use portal lifecycle, restart invalidation, no decision reuse | Required; production implementation absent |
| F5 Medium | Short execution window, request rate bounds and decline cooldown | Proposed; limits and usability unvalidated |
| F6 Medium | Verified requester identity, labeled unverified names and non-authorizing navigation | Requirement revised; portal absent |
| F7 Medium | Mandatory material-change flags, accessible change navigation and balanced controls | Native replacement flags implemented; full portal presentation incomplete |
| F8 Medium | Production browser protections and server-authoritative expiry | Required; prototype is not production evidence |
| F9 Medium | Consistent decision and required audit recording, distinct outcome reporting | Required; storage consistency open |
| F10 Medium | Current review validity and privacy-preserving status reports | Required; production implementation absent |
| F11 Low | Distinguishable bounded long-target presentation in native prompts | Head/tail, omission label and digest prefix implemented and tested |

The updated [first-release requirements](remote-human-approval-first-release.md)
incorporate these corrections and list the remaining decisions. The three
High findings require explicit review before portal implementation. Neither
this reconciliation nor the returned AI disposition is human acceptance.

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
paths remain in place and the proposed browser service remains unavailable.
