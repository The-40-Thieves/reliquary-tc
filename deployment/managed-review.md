---
title: Managed review
description: Operate the browser review of an overwrite in the dedicated managed deployment. What it covers, how to switch it on, what the reviewer and the caller see, and how to check it.
---

Managed review lets a designated person approve or decline one kind of change in a browser, with a
passkey: a `write_note` call that replaces an existing note. It exists for remote MCP clients that
cannot show the server's native confirmation prompt.

**Status: off by default, and not independently reviewed.** The code is in the server, and nothing
runs it unless you switch it on in the dedicated deployment described here. An independent security
review of the implementation and human acceptance in a real browser are still outstanding. Until
both are recorded, treat it as a candidate to evaluate on disposable data, not as a feature for a
vault you care about.

Everything else on the [Human-in-the-loop page](/security/hitl-elicit/) is unchanged. A client that
shows the native form keeps using it, and the `reliquary-tc elicit` token keeps working.

## What it covers {#what-it-covers}

- One operation: `write_note` replacing a note that already exists, when the confirmation gate
  refused the call and the call carries no native token, state or answer.
- One deployment shape: the isolated Linux container of
  [`deploy/managed-review.md`](https://github.com/The-40-Thieves/reliquary-tc/blob/main/deploy/managed-review.md),
  with one vault, the bundled authorization server and authenticated HTTP.
- One decision per change. The reviewer sees the complete current note and the complete proposed
  note. An approval covers exactly those bytes for that caller, and it can be used once.

It does not cover any other tool, a new note, an append, or a deployment without the marker. Every
ordinary check still runs on the call that writes: the folder ACL, the write mode and
compare-and-swap, the poison scan, memory defense and the write gate.

Nothing an agent can send counts as approval. The refusal text, the link prompt and any answer to
either are information only. There is no MCP tool, config key or standing setting that approves a
review.

## The three switches {#the-three-switches}

A vault offers managed review only when all three are set:

1. The deployment marker `RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT=1`, which the Compose template sets.
2. `managedReview.enabled` at the root of the configuration.
3. `managedReview.enabled` on the vault entry.

With any of them missing, `write_note` behaves exactly as it does everywhere else. When at least one
is set and another is missing, startup prints one line on standard error naming the missing ones.
When all three are set, startup prints one `managed review: ON` line naming the vaults.

Changing either key changes the compiled review policy, so it invalidates pending reviews. Turning
a key off stops admission on the next call.

A service started with the marker needs its configuration named, by argument or in
`RELIQUARY_TC_CONFIG`, which the Compose template sets. Without either it exits at once with
`managed review deployment: needs an explicit config`. It never writes a first-run configuration and
never loads the one at the default location.

## Set it up {#set-it-up}

Do steps 1 to 3 before the service starts. The order matters, because a reviewer designation needs
a grant that is bound to the vault without a persona, and the bound has to exist when the grant is
approved.

1. Start from `deploy/config/managed-review.example.json` and `deploy/compose.managed-review.yml`.
   Replace the example origin and resource URL, set `transports.http.allowedHosts` to include the
   issuer host, and replace the `transports.http.trustedProxies` placeholder with the address your
   reverse proxy connects from.
2. Claim the authorization server: `reliquary-tc auth as set-password`.
3. Limit the reviewer's account to the vault: `reliquary-tc auth as vaults set --user <name> --vaults <vault id>`.
4. Start the service. In a browser, sign in at `<issuer>/oauth/login`, register a passkey on
   `<issuer>/oauth/account`, and approve two grants: the MCP client's grant that will request
   writes, and a separate grant with `read:notes` only and no persona.
5. Record the designation: `reliquary-tc auth as reviewers add <grant id> --user <name> --read-grant <grant id>`.
   The ids come from `reliquary-tc auth as grants list`.
6. Test it: `reliquary-tc auth as reviewers check <designation id> --path <note>`. It prints one
   line per condition and exits 1 when one is not met.
7. Set both `managedReview.enabled` keys and restart.

`reviewers add` grants no note access and switches nothing on. A designation that fails `check`
simply never receives a review.

## What the caller sees {#what-the-caller-sees}

A client that would have been refused for lack of a confirmation is still refused. The error code
stays `elicit_required`. What changes is the text and, for some clients, a prompt:

| What the client declares on the request | What it receives |
|---|---|
| Form prompts only | The native confirmation form, as before |
| URL prompts (2026-07-28 protocol over HTTP), with or without form prompts | One link prompt that opens the review page. No native form for that call |
| No prompt support | The text refusal, which names the review page and says to send the identical call again after approval |

Any answer to the link prompt (accept, decline or cancel) leaves the review pending. The review
page address is `<issuer>/oauth/review`, the same for every review, so it identifies no note.

After the reviewer approves, the caller sends the identical call again and the reviewed bytes are
written once. A resent call is also told when the reviewer declined, when the review expired or is
no longer valid, and whether a new review was requested. After a reviewed write ran, a resend is
told how it ended instead of starting another review: applied, failed before any effect, or
unconfirmed (the note may or may not have changed).

## What the reviewer sees {#what-the-reviewer-sees}

The review pages need a signed-in operator session. Without one, `<issuer>/oauth/review` answers 404.

- **The inbox** lists pending reviews for the signed-in reviewer, each with the vault, the note
  path, when it was requested and when it expires. Opening a review does not approve it.
- **The decision page** shows the deadline in UTC with the time left, a "Changes" list of line
  changes with line numbers, then the two complete versions with their byte counts and final line
  endings. The complete versions are what a decision covers.
- **A policy notice** appears above the change list when the vault's memory-defense policy redacted
  part of the proposal. It gives the count of redacted passages and never the removed text. The
  proposed version on the page is exactly what would be written.
- **Approve with passkey** and **Decline with passkey** each run a passkey ceremony bound to that
  review. The server alone decides whether a review is still open.
- **Recently decided** lists the reviewer's own decisions with their outcome: waiting for the
  requester, in progress, written, not written, unconfirmed, expired, withdrawn or declined. It is
  held in memory for up to 24 hours, is empty after a restart, stores no note text and offers
  nothing that can reopen a review.

## Limits and lifetimes {#limits-and-lifetimes}

| Rule | Value |
|---|---|
| A pending review expires | 15 minutes after it was requested |
| An approval must be used by the identical resent call | within 2 minutes |
| A declined change is not queued again | for 2 minutes |
| Pending reviews | at most 3 per caller, 10 per vault, 50 in total |
| Review preparations caused by one caller's refused calls | at most 20 a minute |
| Review audit record | kept 30 days |

Past a limit the call gets the ordinary refusal with no review and no notice.

An approval is void at once when the reviewer signs out or the operator credentials are reset, when
the note changes under the review, when the designation is revoked, and when the review policy
changes. Pending reviews live in process memory: a restart invalidates them, and an execution that
was in flight is recorded as uncertain. A decision is never restored.

## Check it from the shell {#check-it-from-the-shell}

All of these read only. None can approve, decline, prepare or run a review, and none is reachable
from an MCP client.

| Command | What it shows |
|---|---|
| `reliquary-tc auth as review status` | The three switches, the issuer, the review page and the active designations per vault |
| `reliquary-tc auth as review audit [--since <duration or date>] [--limit <n>]` | Review histories as ids, events and times, never note text. Marks a history that did not finish or whose write result is uncertain |
| `reliquary-tc auth as reviewers list [--all]` | Recorded designations |
| `reliquary-tc auth as reviewers check <designation id> [--path <note>]` | Why a designation does or does not take effect |
| `reliquary-tc doctor` | The managed review configuration check (half-set switches, host and proxy warnings) and the approval evidence check, `hitl.approval-evidence` (confirmation outcomes and refusals grouped by client, plus review audit counts) |

The marked deployment refuses `doctor`, because some probes open the cache database for writing.
Run it from the host, without the marker, against the same configuration file. It then reports the
marker as missing and says it read its own environment.

`reliquary-tc auth as review status` reports the marker of the process that runs it, for the same
reason.

## Metrics {#metrics}

With managed review on, the Prometheus exposition at `/metrics` carries a family of series whose
names start with `reliquary_tc_managed_review_`. They count review events, invalidations by cause,
admissions by outcome and link prompts by outcome, and two gauges give the open reviews by state
and the state of the review service. The [Prometheus page](/observability/prometheus/) lists each
series with its labels.

Labels are closed categories only: no vault, note path, account, client or review id. A deployment
without managed review exposes none of these series, and `get_metrics` does not return them.

## Before you rely on it {#before-you-rely-on-it}

Two repository scripts check the deployment, and neither is an approval to switch the feature on:

- `node scripts/managed-vault-deployment.mjs <running-container>` checks the container's identity,
  mounts and privileges.
- `node scripts/managed-review-smoke.mjs <image>` starts the template on its own disposable volumes
  and checks health, the unauthenticated refusals, the review inbox without a session and the
  refusal of a second instance. It signs nobody in and decides nothing.

What is still open:

- An independent security review of the implementation and the deployment.
- A human approving and declining real reviews in a supported browser over HTTPS.
- Acceptance of a fresh release image in an isolated Linux environment.
- Observations of real MCP clients. See the
  [client compatibility page](/getting-started/mcp-clients/#managed-review) for what has been
  measured and how to record a result.

Record each of these with the templates in
[`deploy/managed-review-evidence.md`](https://github.com/The-40-Thieves/reliquary-tc/blob/main/deploy/managed-review-evidence.md).

## Turn it off {#turn-it-off}

Set either `managedReview.enabled` key to `false` and restart, or revoke the designation with
`reliquary-tc auth as reviewers revoke <designation id>`. Both stop admission. Pending reviews are
invalidated, and `write_note` goes back to the ordinary confirmation rules.
