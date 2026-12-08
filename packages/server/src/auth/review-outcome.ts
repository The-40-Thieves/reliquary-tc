// Reviewer wording for what became of a decided request, and the inbox section that shows it.
// Plain text only: nothing here can open, reopen or act on a review.
import type { DecidedOutcome } from "./review-decided";
import { visibleText } from "./review-inert-text";

const OUTCOME_UNAVAILABLE = "Outcome unavailable.";
const WITHDRAWN = "Approved, then withdrawn by the server. Nothing was written.";

const APPROVED_OUTCOMES: Readonly<Record<string, string>> = Object.freeze({
  approved: "Approved. Waiting for the requester to send the request again.",
  execution_started: "Approved. The write is in progress.",
  execution_completed: "Approved and written.",
  execution_failed: "Approved, but not written. The note had changed or the write was refused.",
  execution_uncertain:
    "Approved, but the server could not confirm whether the note was written. Check the note.",
  expired: "Approved, but it expired before the requester used it. Nothing was written.",
  invalidated: WITHDRAWN,
  cancelled: WITHDRAWN,
});

const MAX_DATE_MS = 8.64e15;

/** A UTC time as a `<time>` element, or words when the value is not a representable time. */
export function utcTimeTag(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > MAX_DATE_MS) return "an unknown time";
  const iso = new Date(ms).toISOString();
  return `<time datetime="${iso}">${iso.slice(0, 19).replace("T", " ")} UTC</time>`;
}

function historyFits(row: DecidedOutcome): row is DecidedOutcome & Required<DecidedOutcome> {
  const { latest } = row;
  return latest !== undefined && Number.isSafeInteger(latest.at) && latest.at >= row.decidedAt;
}

/** The outcome in words. A history that is missing or does not fit the decision says so. */
export function decidedOutcomeText(row: DecidedOutcome): string {
  if (!historyFits(row)) return OUTCOME_UNAVAILABLE;
  if (row.decision === "declined")
    return row.latest.event === "declined" ? "Declined. Nothing was written." : OUTCOME_UNAVAILABLE;
  return Object.hasOwn(APPROVED_OUTCOMES, row.latest.event)
    ? (APPROVED_OUTCOMES[row.latest.event] ?? OUTCOME_UNAVAILABLE)
    : OUTCOME_UNAVAILABLE;
}

function decidedItem(row: DecidedOutcome): string {
  const update = historyFits(row) ? ` Last update ${utcTimeTag(row.latest.at)}.` : "";
  return `<li><p><strong>${visibleText(row.vaultId)} / ${visibleText(row.path)}</strong></p>
<p>${decidedOutcomeText(row)}</p>
<p>Decided ${utcTimeTag(row.decidedAt)}.${update}</p></li>`;
}

/** The "Recently decided" section, or nothing at all when the operator has no decisions. */
export function renderDecidedSection(rows: readonly DecidedOutcome[]): string {
  if (!rows.length) return "";
  return `
<section aria-labelledby="recently-decided"><h2 id="recently-decided">Recently decided</h2>
<p>Shows decisions since the server last started, for up to 24 hours. This list is for information only: nothing in it can be opened or changed.</p>
<ul>${rows.map(decidedItem).join("")}</ul></section>`;
}
