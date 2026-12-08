# Managed review evidence records

Templates for the evidence that managed review still lacks. Copy a template, fill it in, and keep
the record with the release it describes. A filled record is an observation. It is not an approval
to switch the feature on, and none of these records replaces the independent security review.

Rules for every record:

- Use disposable synthetic notes in an isolated deployment. Never a real vault.
- A decision is made by an authorized person in a browser. Never automate it.
- Write `unknown` for anything you did not observe. Do not infer it from the vendor or the version.
- Never record credentials, tokens, passkeys, note contents, review page contents, review ids,
  environment variables or raw protocol traces.
- Keep what the server reported apart from what a person saw.

## 1. Release image acceptance

One record per release candidate image.

| Field | Value |
|---|---|
| Date (UTC) | |
| Image reference and digest | |
| Source revision | |
| Host OS, kernel, Docker and Compose versions | |
| Configuration: started from `config/managed-review.example.json`? Differences, by key name only | |
| `node scripts/managed-review-smoke.mjs <image>` result record (the JSON it prints) | |
| `node scripts/managed-vault-deployment.mjs <container>` exit status | |
| Startup lines seen: `managed review: ON`, any missing-switch or warning line | |
| `reliquary-tc auth as review status` (run where, marker reported as) | |
| `reliquary-tc doctor` from the host: `managedReview.config` status | |
| Second marked instance on the same volumes refused? | |
| Clean stop, exit status | |
| All disposable containers and volumes removed? | |
| Not covered by this record | |

## 2. Human decision in a browser

One record per browser and authenticator. Run the approve case and the decline case separately.

| Field | Value |
|---|---|
| Date (UTC) | |
| Image digest and source revision | |
| Reached over HTTPS through which reverse proxy | |
| Browser and version, operating system | |
| Authenticator type (platform, security key, phone) | |
| Reviewer signed in and registered a passkey at `/oauth/account`? | |
| `reliquary-tc auth as reviewers check <designation id> --path <note>` exit status | |
| Inbox listed the review with its request and expiry times? | |
| Decision page: deadline and time left shown? Changes list matched the edit? | |
| Both complete versions matched the synthetic note and the proposed text, byte for byte? | |
| Policy notice shown? Expected (was anything redacted)? | |
| Decision made: approve or decline, by whom | |
| Result of the caller's identical resend | |
| Note after the resend: changed to exactly the proposed bytes, or unchanged | |
| "Recently decided" outcome shown | |
| `reliquary-tc auth as review audit` events for this history, in order | |
| Sign-out before the resend voided the approval? (separate run) | |
| Assistive technology or keyboard-only pass, if tried | |
| Not covered by this record | |

## 3. Client observation

One record per client, version and prompt mode. The table on the
[client compatibility page](https://docs.the40thieves.dev/reliquary-tc/getting-started/mcp-clients)
is the public summary of these.

| Field | Value |
|---|---|
| Date (UTC) | |
| Client and version | |
| Server version or image digest | |
| Transport and negotiated protocol revision | |
| Elicitation modes the client declared | |
| Facade mode | |
| What the client showed: link prompt, text refusal, nothing | |
| Did the person open the review page from the client, or separately | |
| Reviewer decision in the browser | |
| Result of the identical resend | |
| Note changed? | |
| `hitl.approval-evidence` rows for this client (codes and counts only) | |
| Not covered by this record | |

## 4. Independent review

Filled by the reviewer, not by the implementer.

| Field | Value |
|---|---|
| Reviewer and independence from the implementation | |
| Revision and image digest reviewed | |
| Scope: source areas, deployment template, configuration, dependencies | |
| Invariants examined: authentication, authorization, caller and vault binding, human decision, single use, storage integrity | |
| Findings, each with severity and status | |
| Residual risks accepted, and by whom | |
| Conclusion | |
| Date (UTC) | |
