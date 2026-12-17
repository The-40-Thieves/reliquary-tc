import type { Context } from "hono";
import type { SessionGuard } from "../auth/as-operator-store";
import { type RelyingParty, relyingPartyOf } from "../auth/as-passkey";
import type { AsBrowser } from "../auth/as-session";
import { REVIEW_RESPONSE_HEADERS } from "../auth/review-page";
import { readBoundedBody } from "./bounded-body";

type Choice = "approve" | "decline";
type Stage = "options" | "finish";

/** What a decision route drives: a passkey ceremony, then a recorded decision. Implemented by the
 *  note review store (handles are UUIDs) and by held board writes (handles are envelope hashes). */
export interface ReviewDecider {
  beginVerification(
    handle: string,
    session: Readonly<SessionGuard>,
    choice: Choice,
    rp: RelyingParty,
    now: () => number,
  ): Promise<object | undefined>;
  finishApproval(
    handle: string,
    session: Readonly<SessionGuard>,
    body: unknown,
    now: () => number,
  ): Promise<boolean>;
  finishDecline(
    handle: string,
    session: Readonly<SessionGuard>,
    body: unknown,
    now: () => number,
  ): Promise<boolean>;
}

/** A note review's handle. */
export const REVIEW_HANDLE = /^[a-f0-9-]{36}$/;

const WINDOW_MS = 60_000;
const MAX_REVIEW_ATTEMPTS = 8;
const MAX_OPERATOR_ATTEMPTS = 24;
const MAX_PROCESS_ATTEMPTS = 100;
const MAX_IN_FLIGHT = 8;
const BODY_BOUNDS = { maxBytes: 64 * 1024, deadlineMs: 10_000 };

interface Attempt {
  at: number;
  operator: string;
  reviewId: string;
}

/** Process-local request bounds; admitted work keeps its slot until it settles. */
export class ReviewDecisionBudget {
  #attempts: Attempt[] = [];
  #active = 0;
  #lastNow = 0;
  #closed = false;

  acquire(operator: string, reviewId: string, now: number): (() => void) | undefined {
    if (this.#closed || !Number.isSafeInteger(now) || now < this.#lastNow) return undefined;
    this.#lastNow = now;
    this.#attempts = this.#attempts.filter((attempt) => attempt.at > now - WINDOW_MS);
    if (
      this.#active >= MAX_IN_FLIGHT ||
      this.#attempts.length >= MAX_PROCESS_ATTEMPTS ||
      this.#attempts.filter((attempt) => attempt.operator === operator).length >=
        MAX_OPERATOR_ATTEMPTS ||
      this.#attempts.filter((attempt) => attempt.reviewId === reviewId).length >=
        MAX_REVIEW_ATTEMPTS
    )
      return undefined;
    this.#attempts.push({ at: now, operator, reviewId });
    this.#active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#active--;
    };
  }

  close(): void {
    this.#closed = true;
    this.#attempts = [];
  }
}

function refusesDecisionRequest(
  c: Context,
  browser: AsBrowser,
  isActive: (c: Context) => boolean,
  reviewId: string,
  handle: RegExp,
): boolean {
  return (
    !isActive(c) ||
    browser.issuer.protocol !== "https:" ||
    c.req.method !== "POST" ||
    c.req.header("origin") !== browser.issuer.origin ||
    !browser.claimed() ||
    !handle.test(reviewId)
  );
}

function parseDecisionBody(bytes: Uint8Array): object | undefined {
  const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  return parsed;
}

function decisionClock(
  c: Context,
  isActive: (c: Context) => boolean,
  browser: AsBrowser,
): () => number {
  return () => {
    if (!isActive(c) || c.req.raw.signal.aborted) throw new Error("review unavailable");
    return browser.now();
  };
}

/** One private adapter per service. Records decisions, never invokes a tool.
 * Trusted route wiring must resolve the review handle and enforce its own
 * ingress limits. Not mounted. */
export function createReviewDecisionAdapter(
  browser: AsBrowser,
  reviews: ReviewDecider,
  active: (c: Context) => boolean = () => true,
  handle: RegExp = REVIEW_HANDLE,
) {
  const budget = new ReviewDecisionBudget();
  const rp = relyingPartyOf(browser.issuer.href);
  let closed = false;
  const isActive = (c: Context) => !closed && active(c);

  async function decision(c: Context, reviewId: string, choice: Choice, stage: Stage) {
    for (const [key, value] of Object.entries(REVIEW_RESPONSE_HEADERS)) c.header(key, value);
    const unavailable = () => c.json({ error: "review_unavailable" }, 404);
    try {
      if (choice !== "approve" && choice !== "decline") return unavailable();
      if (refusesDecisionRequest(c, browser, isActive, reviewId, handle)) return unavailable();
      const csrf = c.req.header("x-review-csrf") ?? "";
      const session = browser.sessionOf(c);
      if (
        !session ||
        csrf.length !== 43 ||
        !browser.tokenValid(c, `review-${stage}:${choice}:${reviewId}`, csrf, session)
      )
        return unavailable();
      if (!/^application\/json(?:\s*;|$)/i.test(c.req.header("content-type") ?? ""))
        return c.json({ error: "review_unavailable" }, 415);
      const release = budget.acquire(session.sub, reviewId, browser.now());
      if (!release) {
        c.header("Retry-After", "60");
        return c.json({ error: "review_unavailable" }, 429);
      }
      try {
        const read = await readBoundedBody(c.req.raw, BODY_BOUNDS);
        if (!read.ok) {
          if (read.status !== 400) c.header("Connection", "close");
          return c.json({ error: "review_unavailable" }, read.status);
        }
        const parsed = parseDecisionBody(read.bytes);
        if (!parsed) return unavailable();
        const now = decisionClock(c, isActive, browser);
        if (stage === "options") {
          if (Object.keys(parsed).length !== 0) return unavailable();
          const options = await reviews.beginVerification(reviewId, session, choice, rp, now);
          return options ? c.json(options) : unavailable();
        }
        if (Object.keys(parsed).length !== 1 || !("response" in parsed)) return unavailable();
        const verified =
          choice === "approve"
            ? await reviews.finishApproval(reviewId, session, parsed.response, now)
            : await reviews.finishDecline(reviewId, session, parsed.response, now);
        return verified
          ? c.json({ state: choice === "approve" ? "approved" : "declined" })
          : unavailable();
      } finally {
        release();
      }
    } catch {
      return unavailable();
    }
  }

  return {
    close: () => {
      closed = true;
      budget.close();
    },
    options: (c: Context, reviewId: string, choice: Choice) =>
      decision(c, reviewId, choice, "options"),
    finish: (c: Context, reviewId: string, choice: Choice) =>
      decision(c, reviewId, choice, "finish"),
  };
}
