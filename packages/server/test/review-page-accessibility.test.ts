import { describe, expect, it } from "vitest";
import {
  REVIEW_CSS,
  renderDecisionReviewPage,
  renderReviewInboxPage,
  renderReviewPage,
} from "../src/auth/review-page";
import { inspectNoteReviewText } from "../src/vault/review-text";
import { auditReviewHtml, tabOrder, tagsOf, textOf } from "./review-a11y-audit";

const EXPIRES = 1_800_000_000_000;
const NOW = EXPIRES - 14 * 60_000 - 20_000;
const BINDING = {
  reviewId: "00000000-0000-4000-8000-000000000000",
  approve: { options: "a".repeat(43), finish: "b".repeat(43) },
  decline: { options: "c".repeat(43), finish: "d".repeat(43) },
};
const HOSTILE = '</pre><script>alert(1)</script><img src=x onerror=alert(2)><a href="#x">x</a>';

function input(before: string, after: string, path = "notes/agenda.md", policyRedactions = 0) {
  const [b, a] = [before, after].map((text) => inspectNoteReviewText(Buffer.from(text)));
  if (b?.kind !== "text" || a?.kind !== "text") throw new Error("fixture text unavailable");
  return {
    vaultId: "main",
    path,
    before: b,
    after: a,
    expiresAt: EXPIRES,
    operator: "reviewer",
    requester: "writer",
    clientId: "agent",
    policyRedactions,
  };
}

const pendingRow = (csrf: string, path: string) => ({
  reviewId: BINDING.reviewId,
  csrf: csrf.repeat(43),
  vaultId: "main",
  path,
  createdAt: NOW,
  expiresAt: EXPIRES,
});
const PENDING_ROWS = [pendingRow("e", "agenda.md"), pendingRow("f", HOSTILE)];
const decided = (path: string, event?: string) => ({
  vaultId: "main",
  path,
  decision: event === "declined" ? ("declined" as const) : ("approved" as const),
  decidedAt: NOW,
  latest: event ? { event, at: NOW + 1000 } : undefined,
});
const DECIDED_ROWS = [
  decided("agenda.md", "execution_completed"),
  decided(HOSTILE, "declined"),
  decided("minutes.md"),
];

const numbered = (count: number, changed: number[] = []) =>
  Array.from(
    { length: count },
    (_, i) => `line ${i + 1}${changed.includes(i + 1) ? " new" : ""}\n`,
  ).join("");

const bounded = (fill: string) => `${fill.repeat(8)}\n`.repeat(32 * 1024).slice(0, 32 * 1024);

const states: Record<string, () => string> = {
  "pending comparison": () => renderReviewPage(input("Agenda\nOld\n", "Agenda\nNew\n"), NOW),
  "pending decision": () =>
    renderDecisionReviewPage(input(numbered(40), numbered(40, [3, 20, 39])), BINDING, NOW),
  "expired decision": () => renderDecisionReviewPage(input("Old\n", "New\n"), BINDING, EXPIRES + 1),
  "empty replacement": () => renderDecisionReviewPage(input("Old\n", ""), BINDING, NOW),
  "identical versions": () => renderDecisionReviewPage(input("Same\n", "Same\n"), BINDING, NOW),
  "hostile note text": () =>
    renderDecisionReviewPage(input(`${HOSTILE}\n`, `${HOSTILE}!\n`, HOSTILE), BINDING, NOW),
  "32 KiB bounded comparison": () =>
    renderDecisionReviewPage(input(bounded("a"), bounded("b")), BINDING, NOW),
  "32 KiB with many small changes": () =>
    renderDecisionReviewPage(
      input(
        numbered(2000),
        numbered(
          2000,
          [...Array(2000).keys()].filter((i) => i % 9 === 0),
        ),
      ),
      BINDING,
      NOW,
    ),
  "policy changed the proposal": () =>
    renderDecisionReviewPage(input("Old\n", "[REDACTED]\n", HOSTILE, 2), BINDING, NOW),
  "inbox with reviews": () => renderReviewInboxPage(PENDING_ROWS),
  "empty inbox": () => renderReviewInboxPage([]),
  "inbox with reviews and recent decisions": () =>
    renderReviewInboxPage(PENDING_ROWS, DECIDED_ROWS),
  "inbox with recent decisions only": () => renderReviewInboxPage([], DECIDED_ROWS),
};

describe.each(Object.entries(states))("accessibility structure: %s", (_name, html) => {
  it("has one h1, ordered headings, a language, landmarks, named controls and live targets", () => {
    expect(auditReviewHtml(html())).toEqual([]);
  });

  it("keeps note and path text inert", () => {
    const page = html();
    expect(tagsOf(page).filter((tag) => tag.name === "img" || tag.name === "iframe")).toEqual([]);
    const scripts = tagsOf(page).filter((tag) => !tag.close && tag.name === "script");
    expect(scripts.every((tag) => tag.attrs.get("src") === "/oauth/assets/review.js")).toBe(true);
    expect(scripts.length).toBeLessThanOrEqual(1);
    expect(page).not.toContain("onerror=alert(2)>");
  });
});

describe("review page navigation and deadline", () => {
  it("offers section links first and reaches approve then decline last", () => {
    const page = states["pending decision"]?.() ?? "";
    const order = tabOrder(page);
    expect(order.slice(0, 4)).toEqual([
      "#changes",
      "#current-note",
      "#proposed-replacement",
      "#review-decision",
    ]);
    expect(order.slice(-2)).toEqual(["review-approve", "review-decline"]);
    const buttons = tagsOf(page).filter((tag) => !tag.close && tag.name === "button");
    expect(buttons.map((tag) => tag.attrs.get("type"))).toEqual(["button", "button"]);
    expect(buttons.map((tag) => textOf(page, tag))).toEqual([
      "Approve with passkey",
      "Decline with passkey",
    ]);
    expect(page.lastIndexOf("</pre>")).toBeLessThan(page.indexOf('id="review-approve"'));
  });

  it("lists each change with line numbers, words for both sides and working targets", () => {
    const page = states["pending decision"]?.() ?? "";
    for (const n of [1, 2, 3]) {
      expect(page).toContain(`href="#change-${n}"`);
      expect(page).toContain(`id="change-${n}"`);
    }
    expect(page).not.toContain('id="change-4"');
    expect(page).toContain("Change 2 of 3");
    expect(page).toContain("Current note, line 20");
    expect(page).toContain("Proposed replacement, line 20");
    expect(page).toContain("line 20 new\\n");
    expect(page).toContain('<a href="#change-3">Next change</a>');
    expect(page).toContain('<a href="#change-1">Previous change</a>');
  });

  it("states the deadline in UTC, the time left at render and room for local time", () => {
    const page = states["pending decision"]?.() ?? "";
    const time = tagsOf(page).find((tag) => !tag.close && tag.name === "time");
    expect(time?.attrs.get("datetime")).toBe(new Date(EXPIRES).toISOString());
    expect(time && textOf(page, time)).toBe("2027-01-15 08:00:00 UTC");
    expect(page).toContain(`data-remaining-ms="${14 * 60_000 + 20_000}"`);
    expect(page).toContain("14 minutes remained when this page was produced at 07:45:40 UTC");
    expect(page).toContain('id="review-deadline-local"');
    expect(page).toContain('<p id="review-time-alert" role="status" aria-live="polite"></p>');
  });

  it("says an elapsed deadline in words and never from the client clock", () => {
    const page = states["expired decision"]?.() ?? "";
    expect(page).toContain('data-remaining-ms="0"');
    expect(page).toContain("This review has expired.");
    expect(page).toContain('id="review-approve" disabled');
    expect(() => renderReviewPage(input("a", "b"), Number.NaN)).toThrow("review unavailable");
  });

  it("does not list changes when there are none or too many to align", () => {
    expect(states["identical versions"]?.()).toContain("No line differs");
    const page = states["32 KiB bounded comparison"]?.() ?? "";
    expect(page).toContain("differ too extensively");
    expect(page).not.toContain('id="change-1"');
    const many = states["32 KiB with many small changes"]?.() ?? "";
    expect(many).toContain("Change 50 of 222");
    expect(many).not.toContain('id="change-51"');
    expect(many).toContain("172 further changes are not listed");
  });

  it("leaves both complete versions exactly as before the change list existed", () => {
    const page = states["hostile note text"]?.() ?? "";
    const escaped =
      "&lt;/pre&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;&lt;a href=&quot;#x&quot;&gt;x&lt;/a&gt;";
    expect(page).toContain(`<h2 id="current-note">Current note</h2>`);
    expect(page).toContain(`<pre dir="ltr">${escaped}\\n\n</pre></section>`);
    expect(page).toContain(`<pre dir="ltr">${escaped}!\\n\n</pre></section>`);
    expect(page.split(escaped).length - 1).toBe(5);
  });

  it("adds nothing focusable for recent decisions, and announces a policy change in words", () => {
    const both = states["inbox with reviews and recent decisions"]?.() ?? "";
    expect(tabOrder(both)).toEqual(tabOrder(states["inbox with reviews"]?.() ?? ""));
    expect(tabOrder(both)).toHaveLength(2);
    expect(tabOrder(states["inbox with recent decisions only"]?.() ?? "")).toEqual([]);
    const policy = states["policy changed the proposal"]?.() ?? "";
    expect(policy).toContain("2 passages were redacted.");
    expect(policy.indexOf("2 passages were redacted.")).toBeLessThan(
      policy.indexOf('id="changes"'),
    );
  });

  it("marks focus and changes without relying on colour", () => {
    expect(REVIEW_CSS).toContain("a:focus-visible{outline:3px solid");
    expect(REVIEW_CSS).toContain("button:focus-visible{outline:3px solid");
    expect(REVIEW_CSS).not.toContain("text-decoration:none");
    expect(REVIEW_CSS).not.toContain("outline:none");
  });
});
