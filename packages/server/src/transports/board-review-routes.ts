// Routes for held coordination board writes on the review pages:
//
//   GET  /oauth/review/board[?after=<hold>]           waiting holds (admin:board only)
//   POST /oauth/review/board/present                  one hold, its envelope and decision controls
//   POST /oauth/review/board/{approve|decline}/{options|finish}   the passkey decision
//
// Mounted next to the note review routes, behind the same ingress, session, same-origin and CSRF
// checks, and the same decision adapter. Everything is answered with 404 to a request that is not
// from a signed-in operator allowed to decide board writes, so an agent's bearer token learns
// nothing and decides nothing.
import type { Context, Hono } from "hono";
import type { AsBrowser } from "../auth/as-session";
import { type BoardHold, liveDecision } from "../auth/board-approvals";
import type { BoardReviewDecisions } from "../auth/board-review";
import {
  BOARD_REVIEW_BASE,
  renderBoardHoldDecisionPage,
  renderBoardHoldInbox,
} from "../auth/board-review-page";
import { enabledUsername } from "../auth/review-challenge";
import { REVIEW_DECISION_HEADERS, REVIEW_RESPONSE_HEADERS } from "../auth/review-page";
import type { Database } from "../db/types";
import { readBoundedBody } from "./bounded-body";
import { createReviewDecisionAdapter, ReviewDecisionBudget } from "./review-decision";

/** A held board write's handle: its envelope hash. */
const BOARD_HANDLE = /^sha256:[0-9a-f]{64}$/;
const CSRF = /^[A-Za-z0-9_-]{43}$/;
/** How long a presented page offers its decision controls. */
const PAGE_MS = 10 * 60_000;
const FORM = /^application\/x-www-form-urlencoded(?:\s*;|$)/i;

/** Where a page of the list starts: the time and hash of the last hold before it. */
const CURSOR = /^(\d{1,15})\.([0-9a-f]{64})$/;
type Cursor = Pick<BoardHold, "heldAt" | "ref">;

const pageAfter = ({ heldAt, ref }: Cursor) =>
  `${BOARD_REVIEW_BASE}?after=${heldAt}.${ref.slice("sha256:".length)}`;

function parseCursor(value: string): Cursor | undefined {
  const [, heldAt, hash] = CURSOR.exec(value) ?? [];
  return hash === undefined ? undefined : { heldAt: Number(heldAt), ref: `sha256:${hash}` };
}

const presentPurpose = (ref: string) => `board-present:${ref}`;

/** The `ref` and `csrf` fields of a small same-origin form post, or undefined. */
async function presentedForm(c: Context): Promise<{ ref: string; csrf: string } | undefined> {
  if (!FORM.test(c.req.header("content-type") ?? "")) return undefined;
  const read = await readBoundedBody(c.req.raw, { maxBytes: 1024, deadlineMs: 10_000 });
  if (!read.ok) return undefined;
  const fields = new URLSearchParams(new TextDecoder("utf-8", { fatal: true }).decode(read.bytes));
  const ref = fields.get("ref") ?? "";
  const csrf = fields.get("csrf") ?? "";
  return fields.size === 2 && BOARD_HANDLE.test(ref) && CSRF.test(csrf) ? { ref, csrf } : undefined;
}

export function mountBoardReviewRoutes(
  app: Hono,
  browser: AsBrowser,
  oauthDb: Database,
  decisions: BoardReviewDecisions,
  available: (c: Context) => boolean,
) {
  if (browser.issuer.protocol !== "https:") return undefined;
  const adapter = createReviewDecisionAdapter(browser, decisions, available, BOARD_HANDLE);
  const navigation = new ReviewDecisionBudget();
  const withHeaders = (c: Context, headers: Readonly<Record<string, string>>) => {
    for (const [key, value] of Object.entries(headers)) c.header(key, value);
  };
  const missing = (c: Context) => c.text("Review unavailable", 404);

  app.get(BOARD_REVIEW_BASE, (c) => {
    withHeaders(c, REVIEW_RESPONSE_HEADERS);
    try {
      const session = available(c) && browser.claimed() ? browser.sessionOf(c) : undefined;
      const start = c.req.query("after");
      const after = start === undefined ? undefined : parseCursor(start);
      if (start !== undefined && !after) return missing(c);
      const now = browser.now();
      const listed = session ? decisions.waiting(session, now, after) : undefined;
      if (!session || !listed) return missing(c);
      // Each page has its own allowance, so the operator's total bounds a walk through the list.
      const release = navigation.acquire(
        session.sub,
        `board-inbox:${session.sub}:${start ?? ""}`,
        now,
      );
      if (!release) return c.text("Review temporarily unavailable", 429);
      try {
        const last = listed.more ? listed.holds.at(-1) : undefined;
        const items = listed.holds.map((hold) => ({
          hold,
          ...(liveDecision(hold, now)
            ? {}
            : { csrf: browser.formToken(c, presentPurpose(hold.ref), session) }),
        }));
        c.header(
          "content-security-policy",
          "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        );
        return c.html(
          renderBoardHoldInbox({
            items,
            senders: listed.senders,
            continued: after !== undefined,
            ...(last ? { next: pageAfter(last) } : {}),
          }),
        );
      } finally {
        release();
      }
    } catch {
      return missing(c);
    }
  });

  app.post(`${BOARD_REVIEW_BASE}/present`, async (c) => {
    withHeaders(c, REVIEW_DECISION_HEADERS);
    try {
      if (!available(c) || !browser.claimed() || c.req.header("origin") !== browser.issuer.origin)
        return missing(c);
      const session = browser.sessionOf(c);
      if (!session) return missing(c);
      const release = navigation.acquire(
        session.sub,
        `board-present:${session.sub}`,
        browser.now(),
      );
      if (!release) return c.text("Review temporarily unavailable", 429);
      try {
        const form = await presentedForm(c);
        // Asked again after the wait: at shutdown the pages close before auth.db does.
        if (
          !form ||
          !available(c) ||
          !browser.tokenValid(c, presentPurpose(form.ref), form.csrf, session)
        )
          return missing(c);
        const now = browser.now();
        const hold = decisions.held(form.ref, session, now);
        const operator = enabledUsername(oauthDb, session.sub);
        if (!hold || operator === undefined || c.req.raw.signal.aborted) return missing(c);
        const tokens = (choice: "approve" | "decline") => ({
          options: browser.formToken(c, `review-options:${choice}:${hold.ref}`, session),
          finish: browser.formToken(c, `review-finish:${choice}:${hold.ref}`, session),
        });
        return c.html(
          renderBoardHoldDecisionPage(
            hold,
            operator,
            { approve: tokens("approve"), decline: tokens("decline") },
            now + PAGE_MS,
          ),
        );
      } finally {
        release();
      }
    } catch {
      return missing(c);
    }
  });

  for (const choice of ["approve", "decline"] as const) {
    app.post(`${BOARD_REVIEW_BASE}/${choice}/options`, (c) =>
      adapter.options(c, c.req.header("x-review-handle") ?? "", choice),
    );
    app.post(`${BOARD_REVIEW_BASE}/${choice}/finish`, (c) =>
      adapter.finish(c, c.req.header("x-review-handle") ?? "", choice),
    );
  }
  return {
    close: () => {
      navigation.close();
      adapter.close();
    },
  };
}
