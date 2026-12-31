import type { inspectNoteReviewText } from "../vault/review-text";
import { escapeHtml } from "./as-pages";
import { renderChangeList } from "./review-change-list";
import type { DecidedOutcome } from "./review-decided";
import { visibleText } from "./review-inert-text";
import { renderDecidedSection, utcTimeTag } from "./review-outcome";

type ReviewText = Extract<ReturnType<typeof inspectNoteReviewText>, { kind: "text" }>;

export interface ReviewPageInput {
  vaultId: string;
  path: string;
  before: ReviewText;
  after: ReviewText;
  expiresAt: number;
  operator: string;
  requester: string;
  clientId: string;
  /** Passages server policy redacted from the proposal. Zero shows no notice. */
  policyRedactions: number;
}

export const REVIEW_RESPONSE_HEADERS = Object.freeze({
  "content-security-policy":
    "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
});

export const REVIEW_DECISION_HEADERS = Object.freeze({
  ...REVIEW_RESPONSE_HEADERS,
  "content-security-policy":
    "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
});

export const REVIEW_JS_PATH = "/oauth/assets/review.js";

export const REVIEW_CSS = `body{font:1rem/1.5 system-ui,sans-serif;background:#f6f6f7;color:#202124;margin:0}
main{max-width:72rem;margin:auto;padding:1rem}
dt{font-weight:bold}dd{margin:0 0 .75rem;overflow-wrap:anywhere}
.comparison{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,24rem),1fr));gap:1rem}
section{min-width:0;background:white;border:1px solid #aaa;border-radius:.5rem;padding:1rem}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font:1rem/1.5 monospace}
.decision{margin-top:1rem}
.choices{display:flex;flex-wrap:wrap;gap:.75rem}
button{font:inherit;color:#202124;background:#fff;border:2px solid #555;border-radius:.25rem;padding:.6rem 1rem;min-height:44px}
button:focus-visible{outline:3px solid #245b9e;outline-offset:3px}
button:disabled{opacity:.7}
a{color:#1a4f8b}
a:focus-visible{outline:3px solid #245b9e;outline-offset:3px}
nav{max-width:72rem;margin:auto;padding:1rem 1rem 0}
nav ul,.pending{display:flex;flex-wrap:wrap;gap:.25rem 1.5rem;list-style:none;margin:0;padding:0}
section{margin-bottom:1rem}
.change{border-top:1px solid #aaa}
.steps{display:flex;flex-wrap:wrap;gap:.25rem 1.5rem}
`;

function comparison(id: string, title: string, { text, summary }: ReviewText): string {
  const flags = summary.displayFlags;
  const notices = [
    summary.hasBom && "Byte order mark",
    flags.mixedLineEndings && "Mixed line endings",
    flags.bidiControl && "Bidirectional controls",
    flags.formatControl && "Format controls",
    flags.otherControl && "Other control characters",
  ].filter(Boolean);
  return `<section><h2 id="${id}">${title}</h2><p>${summary.bytes} UTF-8 bytes. Final line ending: ${summary.finalLineEnding}.</p>
${notices.length ? `<p>Notices: ${notices.join("; ")}.</p>` : ""}
${text.length ? `<pre dir="ltr">${visibleText(text)}</pre>` : "<p>Empty note.</p>"}</section>`;
}

const utc = (ms: number) => `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;

/** Deadline rows. Time left comes from the stored deadline and the server clock only. */
function deadline(expiresAt: number, now: number): string {
  if (!Number.isFinite(now)) throw new Error("review unavailable");
  const left = Math.max(0, Math.floor(expiresAt - now));
  const minutes = Math.floor(left / 60_000);
  const amount =
    minutes < 1 ? "Less than 1 minute" : `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const text = left
    ? `${amount} remained when this page was produced at ${utc(now).slice(11)}. Without scripts this figure does not update.`
    : "This review has expired.";
  return `<dt>Review expires</dt><dd><time id="review-deadline" datetime="${new Date(expiresAt).toISOString()}">${utc(expiresAt)}</time><span id="review-deadline-local"></span></dd>
<dt>Time remaining</dt><dd id="review-remaining" data-remaining-ms="${left}">${text}</dd>`;
}

/** Says that policy changed the proposal, from the processing count alone: never what was removed. */
function policyNotice(redactions: number): string {
  if (!Number.isSafeInteger(redactions) || redactions < 0) throw new Error("review unavailable");
  if (redactions === 0) return "";
  const amount = redactions === 1 ? "1 passage was" : `${redactions} passages were`;
  return `<p id="policy-notice"><strong>Server policy changed this proposal before it reached you:</strong> ${amount} redacted. The proposed version below is exactly what would be written.</p>
`;
}

const SECTION_LINKS = [
  ["changes", "Changes"],
  ["current-note", "Current note"],
  ["proposed-replacement", "Proposed replacement"],
] as const;

function renderPage(input: ReviewPageInput, now: number, decision?: string): string {
  const links = [...SECTION_LINKS, ...(decision ? [["review-decision", "Record a decision"]] : [])];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Review note replacement</title>
<link rel="stylesheet" href="/oauth/review.css"></head>
<body><nav aria-label="Skip to a section"><ul>${links.map(([id, text]) => `<li><a href="#${id}">${text}</a></li>`).join("")}</ul></nav>
<main><h1>Review note replacement</h1>
<p>${decision ? "Review both complete versions before deciding. Recording approval does not write the note." : "Comparison only. Nothing is approved or written on this page."}</p>
<dl><dt>Signed-in operator</dt><dd>${visibleText(input.operator)}</dd>
<dt>Requesting account</dt><dd>${visibleText(input.requester)}</dd>
<dt>Registered client ID (from verified token)</dt><dd>${visibleText(input.clientId)}</dd>
<dt>Vault</dt><dd>${visibleText(input.vaultId)}</dd>
<dt>Note</dt><dd>${visibleText(input.path)}</dd>
${deadline(input.expiresAt, now)}</dl>
<p>Backslashes and invisible controls are displayed as escapes. Line ending markers show the original line endings; displayed wrapping is not part of the text.</p>
${policyNotice(input.policyRedactions)}${renderChangeList(input.before.text, input.after.text)}
<div class="comparison">${comparison("current-note", "Current note", input.before)}${comparison("proposed-replacement", "Proposed replacement", input.after)}</div>
${decision ?? ""}
</main></body></html>`;
}

export interface ReviewInboxItem {
  reviewId: string;
  csrf: string;
  vaultId: string;
  path: string;
  createdAt: number;
  expiresAt: number;
}

/** The signed-in operator's pending reviews, then a link to the held board writes when `boardsPath`
 * is given, then that operator's own recent decisions as plain text. Opening a review decides nothing. */
export function renderReviewInboxPage(
  items: readonly ReviewInboxItem[],
  decided: readonly DecidedOutcome[] = [],
  boardsPath?: string,
): string {
  const forms = items.map(
    (item) => `<li><form method="post" action="/oauth/review/present">
<input type="hidden" name="review" value="${escapeHtml(item.reviewId)}">
<input type="hidden" name="csrf" value="${escapeHtml(item.csrf)}">
<button type="submit">Review ${escapeHtml(item.vaultId)} / ${escapeHtml(item.path)}</button>
</form><p>Requested ${utcTimeTag(item.createdAt)}. Expires ${utcTimeTag(item.expiresAt)}.</p></li>`,
  );
  const boards = boardsPath
    ? `\n<p><a href="${escapeHtml(boardsPath)}">Held board writes</a></p>`
    : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pending reviews</title><link rel="stylesheet" href="/oauth/review.css"></head>
<body><main><h1>Pending reviews</h1><p>Choose a comparison to inspect. Opening a review does not approve it.</p>
${forms.length ? `<ul class="pending">${forms.join("")}</ul>` : "<p>No pending reviews available.</p>"}${boards}${renderDecidedSection(decided)}</main></body></html>`;
}

/** Read-only rendering of an already authorized comparison; no decision controls or scripts. */
export function renderReviewPage(input: ReviewPageInput, now: number): string {
  return renderPage(input, now);
}

interface ChoiceTokens {
  options: string;
  finish: string;
}

export interface DecisionPageBinding {
  reviewId: string;
  approve: ChoiceTokens;
  decline: ChoiceTokens;
}

/** Where a decision panel posts and what it says. The note review is the default. */
export interface DecisionPanelText {
  /** A route base under /oauth/review the script posts `/{choice}/{stage}` to. */
  endpoint?: string;
  intro: string;
  approveRecorded?: string;
  declineRecorded?: string;
}

/** The passkey decision controls and their script, bound to one handle and server-minted tokens. */
export function renderDecisionPanel(
  handle: string,
  tokens: Omit<DecisionPageBinding, "reviewId">,
  expiresAt: number,
  text: DecisionPanelText,
): string {
  const token = (value: string) => {
    if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error("review unavailable");
    return escapeHtml(value);
  };
  const endpointValid =
    text.endpoint === undefined ||
    text.endpoint === "/oauth/review" ||
    /^\/oauth\/review\/[a-z]+$/.test(text.endpoint);
  if (!endpointValid) throw new Error("review unavailable");
  const optional = [
    text.endpoint && `data-endpoint="${escapeHtml(text.endpoint)}"`,
    text.approveRecorded && `data-approve-recorded="${escapeHtml(text.approveRecorded)}"`,
    text.declineRecorded && `data-decline-recorded="${escapeHtml(text.declineRecorded)}"`,
  ].filter(Boolean);
  return `<section class="decision" id="review-decision"
data-review="${escapeHtml(handle)}" data-expires="${expiresAt}"${optional.map((a) => `\n${a}`).join("")}
data-approve-options="${token(tokens.approve.options)}" data-approve-finish="${token(tokens.approve.finish)}"
data-decline-options="${token(tokens.decline.options)}" data-decline-finish="${token(tokens.decline.finish)}">
<h2>Record a decision</h2>
<p>${escapeHtml(text.intro)}</p>
<div class="choices"><button type="button" id="review-approve" disabled>Approve with passkey</button>
<button type="button" id="review-decline" disabled>Decline with passkey</button></div>
<p id="review-status" role="status" aria-live="polite">Passkey verification is unavailable until the page is ready.</p>
<p id="review-time-alert" role="status" aria-live="polite"></p>
</section><script src="${REVIEW_JS_PATH}" defer></script>`;
}

/** Called only after authenticated presentation, with server-minted session tokens. */
export function renderDecisionReviewPage(
  input: ReviewPageInput,
  binding: DecisionPageBinding,
  now: number,
): string {
  if (!/^[a-f0-9-]{36}$/.test(binding.reviewId)) throw new Error("review unavailable");
  return renderPage(
    input,
    now,
    renderDecisionPanel(binding.reviewId, binding, input.expiresAt, {
      intro:
        "Either choice requires your passkey. Approval only records a decision for this replacement; decline refuses it.",
    }),
  );
}
