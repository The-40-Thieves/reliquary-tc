import type { inspectNoteReviewText } from "../vault/review-text";
import { escapeHtml } from "./as-pages";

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
`;

function visibleText(text: string): string {
  const visible = text.replace(/\\|\r\n|[\r\n\t]|\p{Cf}|\p{Cc}|\p{Zl}|\p{Zp}/gu, (char) => {
    switch (char) {
      case "\\":
        return "\\\\";
      case "\r\n":
        return "\\r\\n\n";
      case "\r":
        return "\\r\n";
      case "\n":
        return "\\n\n";
      case "\t":
        return "\\t";
      default:
        return `\\u{${char.codePointAt(0)?.toString(16).toUpperCase()}}`;
    }
  });
  return escapeHtml(visible);
}

function comparison(title: string, { text, summary }: ReviewText): string {
  const flags = summary.displayFlags;
  const notices = [
    summary.hasBom && "Byte order mark",
    flags.mixedLineEndings && "Mixed line endings",
    flags.bidiControl && "Bidirectional controls",
    flags.formatControl && "Format controls",
    flags.otherControl && "Other control characters",
  ].filter(Boolean);
  return `<section><h2>${title}</h2><p>${summary.bytes} UTF-8 bytes. Final line ending: ${summary.finalLineEnding}.</p>
${notices.length ? `<p>Notices: ${notices.join("; ")}.</p>` : ""}
${text.length ? `<pre dir="ltr">${visibleText(text)}</pre>` : "<p>Empty note.</p>"}</section>`;
}

function renderPage(input: ReviewPageInput, decision?: string): string {
  const deadline = new Date(input.expiresAt).toISOString();
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Review note replacement</title>
<link rel="stylesheet" href="/oauth/review.css"></head>
<body><main><h1>Review note replacement</h1>
<p>${decision ? "Review both complete versions before deciding. Recording approval does not write the note." : "Comparison only. Nothing is approved or written on this page."}</p>
<dl><dt>Signed-in operator</dt><dd>${visibleText(input.operator)}</dd>
<dt>Requesting account</dt><dd>${visibleText(input.requester)}</dd>
<dt>Registered client ID (from verified token)</dt><dd>${visibleText(input.clientId)}</dd>
<dt>Vault</dt><dd>${visibleText(input.vaultId)}</dd>
<dt>Note</dt><dd>${visibleText(input.path)}</dd>
<dt>Review expires (UTC)</dt><dd><time datetime="${deadline}">${deadline}</time></dd></dl>
<p>Backslashes and invisible controls are displayed as escapes. Line ending markers show the original line endings; displayed wrapping is not part of the text.</p>
<div class="comparison">${comparison("Current note", input.before)}${comparison("Proposed replacement", input.after)}</div>
${decision ?? ""}
</main></body></html>`;
}

/** Read-only rendering of an already authorized comparison; no decision controls or scripts. */
export function renderReviewPage(input: ReviewPageInput): string {
  return renderPage(input);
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

/** Called only after authenticated presentation, with server-minted session tokens. */
export function renderDecisionReviewPage(
  input: ReviewPageInput,
  binding: DecisionPageBinding,
): string {
  const token = (value: string) => {
    if (!/^[A-Za-z0-9_-]{43}$/.test(value)) throw new Error("review unavailable");
    return escapeHtml(value);
  };
  if (!/^[a-f0-9-]{36}$/.test(binding.reviewId)) throw new Error("review unavailable");
  return renderPage(
    input,
    `<section class="decision" id="review-decision"
data-review="${escapeHtml(binding.reviewId)}" data-expires="${input.expiresAt}"
data-approve-options="${token(binding.approve.options)}" data-approve-finish="${token(binding.approve.finish)}"
data-decline-options="${token(binding.decline.options)}" data-decline-finish="${token(binding.decline.finish)}">
<h2>Record a decision</h2>
<p>Either choice requires your passkey. Approval only records a decision for this replacement; decline refuses it.</p>
<div class="choices"><button type="button" id="review-approve" disabled>Approve with passkey</button>
<button type="button" id="review-decline" disabled>Decline with passkey</button></div>
<p id="review-status" role="status" aria-live="polite">Passkey verification is unavailable until the page is ready.</p>
</section><script src="${REVIEW_JS_PATH}" defer></script>`,
  );
}
