import { expect, it } from "vitest";
import {
  REVIEW_DECISION_HEADERS,
  REVIEW_RESPONSE_HEADERS,
  renderDecisionReviewPage,
  renderReviewInboxPage,
  renderReviewPage,
} from "../src/auth/review-page";
import { inspectNoteReviewText } from "../src/vault/review-text";

const NOW = 1_800_000_000_000 - 600_000;

it("renders the entire comparison as inert, visibly exact text with a clear deadline", () => {
  const before = inspectNoteReviewText(Buffer.from("\uFEFF# Agenda\r\nA & B\n"));
  const after = inspectNoteReviewText(Buffer.from("# Agenda\n<meeting>\t\\n\u200b"));
  if (before.kind !== "text" || after.kind !== "text") throw new Error("fixture text unavailable");
  const page = renderReviewPage(
    {
      vaultId: "main",
      path: "notes/agenda.md",
      before,
      after,
      expiresAt: 1_800_000_000_000,
      operator: "reviewer",
      requester: "writer",
      clientId: "https://example.invalid/client",
      policyRedactions: 0,
    },
    NOW,
  );
  expect(page).toContain("\\u{FEFF}# Agenda\\r\\n\nA &amp; B\\n");
  expect(page).toContain("&lt;meeting&gt;\\t\\\\n\\u{200B}");
  expect(page).toContain("Mixed line endings");
  expect(page).toContain("Format controls");
  expect(page).toContain("notes/agenda.md");
  expect(page).toContain("reviewer");
  expect(page).toContain("writer");
  expect(page).toContain("https://example.invalid/client");
  expect(page).toContain("Registered client ID (from verified token)");
  expect(page).toContain(new Date(1_800_000_000_000).toISOString());
  expect(page).not.toContain("<script");
  expect(page).not.toContain("<form");
  expect(REVIEW_RESPONSE_HEADERS).toMatchObject({
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
  });
});

it("preserves maximum-size content and distinguishes an empty replacement", () => {
  const before = inspectNoteReviewText(Buffer.from("'".repeat(32 * 1024)));
  const after = inspectNoteReviewText(Buffer.alloc(0));
  if (before.kind !== "text" || after.kind !== "text") throw new Error("fixture text unavailable");
  const page = renderReviewPage(
    {
      vaultId: "main",
      path: "agenda.md",
      before,
      after,
      expiresAt: 1_800_000_000_000,
      operator: "reviewer",
      requester: "writer",
      clientId: "agent",
      policyRedactions: 0,
    },
    NOW,
  );
  expect(page).toContain("&#39;".repeat(32 * 1024));
  expect(page).toContain("32768 UTF-8 bytes");
  expect(page).toContain("Empty note.");
});

it("renders deliberate, initially disabled decision controls after the comparison", () => {
  const before = inspectNoteReviewText(Buffer.from("Original agenda"));
  const after = inspectNoteReviewText(Buffer.from("Revised agenda"));
  if (before.kind !== "text" || after.kind !== "text") throw new Error("fixture text unavailable");
  const page = renderDecisionReviewPage(
    {
      vaultId: "main",
      path: "agenda.md",
      before,
      after,
      expiresAt: 1_800_000_000_000,
      operator: "reviewer",
      requester: "writer",
      clientId: "agent",
      policyRedactions: 0,
    },
    {
      reviewId: "00000000-0000-4000-8000-000000000000",
      approve: { options: "a".repeat(43), finish: "b".repeat(43) },
      decline: { options: "c".repeat(43), finish: "d".repeat(43) },
    },
    NOW,
  );
  expect(page.indexOf("Proposed replacement")).toBeLessThan(page.indexOf("Approve with passkey"));
  expect(page).toContain('<button type="button" id="review-approve" disabled>');
  expect(page).toContain('<button type="button" id="review-decline" disabled>');
  expect(page).toContain('role="status"');
  expect(page).toContain('<script src="/oauth/assets/review.js" defer></script>');
  expect(page).toContain("Recording approval does not write the note");
  expect(page).not.toContain("<form");
  expect(REVIEW_DECISION_HEADERS["content-security-policy"]).toContain("script-src 'self'");
  expect(REVIEW_DECISION_HEADERS["content-security-policy"]).toContain("form-action 'none'");
});

const BINDING = {
  reviewId: "00000000-0000-4000-8000-000000000000",
  approve: { options: "a".repeat(43), finish: "b".repeat(43) },
  decline: { options: "c".repeat(43), finish: "d".repeat(43) },
};
const POLICY_LEAD = "Server policy changed this proposal before it reached you:";
const POLICY_TAIL = "The proposed version below is exactly what would be written.";

function decisionPage(policyRedactions: number): string {
  const before = inspectNoteReviewText(Buffer.from("Original agenda\n"));
  const after = inspectNoteReviewText(Buffer.from("Revised agenda\n[REDACTED]\n"));
  if (before.kind !== "text" || after.kind !== "text") throw new Error("fixture text unavailable");
  const input = {
    vaultId: "main",
    path: "agenda.md",
    before,
    after,
    expiresAt: 1_800_000_000_000,
    operator: "reviewer",
    requester: "writer",
    clientId: "agent",
    policyRedactions,
  };
  return renderDecisionReviewPage(input, BINDING, NOW);
}

it("says before the change list that server policy changed the proposal", () => {
  const page = decisionPage(2);
  const notice = `${POLICY_LEAD}</strong> 2 passages were redacted. ${POLICY_TAIL}`;
  expect(page).toContain(notice);
  expect(page.indexOf(notice)).toBeLessThan(page.indexOf('<h2 id="changes">'));
  expect(page.indexOf(notice)).toBeLessThan(page.indexOf('<h2 id="current-note">'));
  expect(page.indexOf(notice)).toBeGreaterThan(page.indexOf("</dl>"));
  expect(decisionPage(1)).toContain(
    `${POLICY_LEAD}</strong> 1 passage was redacted. ${POLICY_TAIL}`,
  );
  expect(decisionPage(1)).not.toContain("passages");
});

it("leaves the page exactly as it was when policy redacted nothing", () => {
  const plain = decisionPage(0);
  expect(plain).not.toContain("Server policy");
  expect(plain).not.toContain("policy-notice");
  const noticed = decisionPage(2);
  const from = noticed.indexOf('<p id="policy-notice">');
  const to = noticed.indexOf("</p>\n", from) + "</p>\n".length;
  expect(from).toBeGreaterThan(0);
  expect(noticed.slice(0, from) + noticed.slice(to)).toBe(plain);
});

it.each([-1, 1.5, Number.NaN, 2 ** 53])("refuses to render a redaction count of %s", (count) => {
  expect(() => decisionPage(count)).toThrow("review unavailable");
});

const EXPIRES = 1_800_000_000_000;
const HOSTILE = '</li><script>alert(1)</script><a href="/oauth/review">x</a>\u202e';
const PENDING = {
  reviewId: BINDING.reviewId,
  csrf: "e".repeat(43),
  vaultId: "main",
  path: "agenda.md",
  createdAt: EXPIRES - 15 * 60_000,
  expiresAt: EXPIRES,
};
const EMPTY_INBOX = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pending reviews</title><link rel="stylesheet" href="/oauth/review.css"></head>
<body><main><h1>Pending reviews</h1><p>Choose a comparison to inspect. Opening a review does not approve it.</p>
<p>No pending reviews available.</p></main></body></html>`;

it("shows when each pending review was requested and expires, outside its button", () => {
  const page = renderReviewInboxPage([PENDING]);
  expect(page).toContain('<button type="submit">Review main / agenda.md</button>');
  expect(page).toContain(`<input type="hidden" name="review" value="${BINDING.reviewId}">`);
  expect(page).toContain(`<input type="hidden" name="csrf" value="${"e".repeat(43)}">`);
  expect(page).toContain(
    'Requested <time datetime="2027-01-15T07:45:00.000Z">2027-01-15 07:45:00 UTC</time>.',
  );
  expect(page).toContain(
    'Expires <time datetime="2027-01-15T08:00:00.000Z">2027-01-15 08:00:00 UTC</time>.',
  );
  expect(page.indexOf("</form>")).toBeLessThan(page.indexOf("Requested <time"));
  expect(page).not.toContain("<script");
  expect(page).not.toContain("Recently decided");
});

it("renders an inbox with nothing pending and nothing decided exactly as before", () => {
  expect(renderReviewInboxPage([])).toBe(EMPTY_INBOX);
  expect(renderReviewInboxPage([], [])).toBe(EMPTY_INBOX);
});

const decidedRow = (path: string, event: string, at = EXPIRES + 60_000) => ({
  vaultId: "main",
  path,
  decision: event === "declined" ? ("declined" as const) : ("approved" as const),
  decidedAt: EXPIRES,
  latest: { event, at },
});

it("lists recent decisions as plain text with their outcome and both times", () => {
  const page = renderReviewInboxPage([], [decidedRow("agenda.md", "execution_completed")]);
  const section = page.slice(page.indexOf("<section"), page.indexOf("</section>"));
  expect(page.indexOf("No pending reviews available.")).toBeLessThan(page.indexOf("<section"));
  expect(section).toContain('<h2 id="recently-decided">Recently decided</h2>');
  expect(section).toContain("Shows decisions since the server last started");
  expect(section).toContain("main / agenda.md");
  expect(section).toContain("Approved and written.");
  expect(section).toContain(
    'Decided <time datetime="2027-01-15T08:00:00.000Z">2027-01-15 08:00:00 UTC</time>.',
  );
  expect(section).toContain(
    'Last update <time datetime="2027-01-15T08:01:00.000Z">2027-01-15 08:01:00 UTC</time>.',
  );
  for (const control of ["<form", "<a ", "<button", "<input", "href", BINDING.reviewId])
    expect(section).not.toContain(control);
  expect(section).not.toContain("Review main / agenda.md<");
});

it("keeps a hostile path inert in the decided section and says when the outcome is unknown", () => {
  const rows = [decidedRow(HOSTILE, "declined"), { ...decidedRow("b.md", "x"), latest: undefined }];
  const page = renderReviewInboxPage([PENDING], rows);
  const section = page.slice(page.indexOf("<section"));
  expect(section).toContain(
    "&lt;/li&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;a href=&quot;/oauth/review&quot;&gt;x&lt;/a&gt;\\u{202E}",
  );
  expect(section).not.toContain("<script");
  expect(section).not.toContain("<a ");
  expect(section).toContain("Declined. Nothing was written.");
  expect(section).toContain("Outcome unavailable.");
  expect(section.split("<time").length - 1).toBe(3);
});
