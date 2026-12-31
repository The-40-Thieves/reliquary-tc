// Pages for held coordination board writes: the list of holds awaiting a decision, and one hold
// with its envelope and the passkey decision controls. Same stylesheet, script and headers as the
// note review pages; the envelope is shown exactly, every string made visible (controls and
// invisible characters as escapes), so the operator sees the bytes the approval covers.
import { escapeHtml } from "./as-pages";
import { type BoardHold, type BoardHoldCount, MAX_HELD_BYTES } from "./board-approvals";
import { visibleText } from "./review-inert-text";
import { utcTimeTag } from "./review-outcome";
import { type DecisionPageBinding, renderDecisionPanel } from "./review-page";

export const BOARD_REVIEW_BASE = "/oauth/review/board";

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
<title>${escapeHtml(title)}</title><link rel="stylesheet" href="/oauth/review.css"></head>
<body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
}

const summary = (hold: BoardHold) =>
  `${visibleText(hold.kind)} from ${visibleText(hold.sender)} on board ${visibleText(hold.board)}`;

export interface BoardHoldInboxItem {
  hold: BoardHold;
  csrf: string;
}

export interface BoardHoldInbox {
  items: readonly BoardHoldInboxItem[];
  /** Open holds per sender, over every page. */
  senders: readonly BoardHoldCount[];
  /** The address of the next page, when there is one. */
  next?: string;
  /** True on every page but the first. */
  continued: boolean;
}

/** One page of holds awaiting a decision, oldest first. Opening one decides nothing. */
export function renderBoardHoldInbox({ items, senders, next, continued }: BoardHoldInbox): string {
  const forms = items.map(
    ({ hold, csrf }) => `<li><form method="post" action="${BOARD_REVIEW_BASE}/present">
<input type="hidden" name="ref" value="${escapeHtml(hold.ref)}">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<button type="submit">Review ${summary(hold)}</button>
</form><p>Held ${utcTimeTag(hold.heldAt)}.</p></li>`,
  );
  const counts = senders.map(
    ({ board, sender, held }) =>
      `<li>${visibleText(sender)} on board ${visibleText(board)}: ${held}</li>`,
  );
  const links = [
    ...(continued ? [`<li><a href="${BOARD_REVIEW_BASE}">First page</a></li>`] : []),
    ...(next === undefined ? [] : [`<li><a href="${escapeHtml(next)}">Next page</a></li>`]),
  ];
  return page(
    "Held board writes",
    `<p>Board writes an agent sent that wait for a human decision. Opening one does not approve it. The oldest come first.</p>
${counts.length ? `<h2>Waiting from each sender</h2><ul>${counts.join("")}</ul>` : ""}
${forms.length ? `<ul class="pending">${forms.join("")}</ul>` : `<p>No ${continued ? "more " : ""}held board writes.</p>`}
${links.length ? `<nav aria-label="Pages"><ul>${links.join("")}</ul></nav>` : ""}`,
  );
}

/** The envelope as indented JSON, each line made visible. */
function envelopeText(hold: BoardHold): string {
  if (hold.envelope === null)
    return `<p>The envelope is not stored for this hold. It is stored when the sender retries, if it has at most ${MAX_HELD_BYTES} bytes.</p>`;
  const pretty = JSON.stringify(JSON.parse(hold.envelope), null, 2);
  return `<pre dir="ltr">${pretty.split("\n").map(visibleText).join("\n")}</pre>`;
}

/** One hold and its decision controls. Called only after authenticated presentation. */
export function renderBoardHoldDecisionPage(
  hold: BoardHold,
  operator: string,
  tokens: Omit<DecisionPageBinding, "reviewId">,
  expiresAt: number,
): string {
  // A hold without its envelope cannot be decided here: the human must see what they approve.
  const decision =
    hold.envelope === null
      ? ""
      : renderDecisionPanel(hold.ref, tokens, expiresAt, {
          endpoint: BOARD_REVIEW_BASE,
          intro:
            "Either choice requires your passkey. Approval lets the sender's next identical retry commit once, within 24 hours; decline refuses it.",
          approveRecorded:
            "Approval recorded. The sender's next identical retry within 24 hours will commit. Nothing was written by this page.",
          declineRecorded: "Decline recorded. The sender's next identical retry will be refused.",
        });
  return page(
    "Review held board write",
    `<dl><dt>Signed-in operator</dt><dd>${visibleText(operator)}</dd>
<dt>Board</dt><dd>${visibleText(hold.board)}</dd>
<dt>Sender</dt><dd>${visibleText(hold.sender)}</dd>
<dt>Kind</dt><dd>${visibleText(hold.kind)}</dd>
<dt>Message id</dt><dd>${visibleText(hold.messageId)}</dd>
<dt>Held</dt><dd>${utcTimeTag(hold.heldAt)}</dd>
<dt>Reference</dt><dd>${visibleText(hold.ref)}</dd></dl>
<section><h2 id="envelope">Envelope</h2>
<p>Backslashes and invisible controls are displayed as escapes. Approval covers exactly these bytes; a changed envelope is held again.</p>
${envelopeText(hold)}</section>
${decision}`,
  );
}
