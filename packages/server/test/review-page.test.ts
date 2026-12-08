import { expect, it } from "vitest";
import {
  REVIEW_DECISION_HEADERS,
  REVIEW_RESPONSE_HEADERS,
  renderDecisionReviewPage,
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
