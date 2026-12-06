import type { Context, Hono } from "hono";
import { escapeHtml } from "../auth/as-pages";
import type { ReviewCallerIdentity } from "../auth/as-review-identity";
import type { AsBrowser } from "../auth/as-session";
import { REVIEW_DECISION_JS } from "../auth/review-decision-asset";
import { REVIEW_CSS, REVIEW_JS_PATH, REVIEW_RESPONSE_HEADERS } from "../auth/review-page";
import type { PendingReviewStore } from "../auth/review-pending";
import { presentAuthenticatedReview } from "../auth/review-presentation";
import { readBoundedBody } from "./bounded-body";
import { createReviewDecisionAdapter, ReviewDecisionBudget } from "./review-decision";
import { createReviewIngress } from "./review-ingress";

const BASE = "/oauth/review";
const mountedStores = new WeakSet<PendingReviewStore>();

/** Private route bundle, separate from operation admission and execution.
 * Mount at most once per service. */
export function mountPrivateReviewRoutes(
  app: Hono,
  browser: AsBrowser,
  reviews: PendingReviewStore,
  sourceOf?: (c: Context) => string | undefined,
  available: (c: Context) => boolean = () => true,
  requesterOf?: (c: Context) => Promise<(() => ReviewCallerIdentity | undefined) | undefined>,
) {
  if (browser.issuer.protocol !== "https:" || mountedStores.has(reviews)) return;
  mountedStores.add(reviews);
  const ingress = createReviewIngress(browser.now, sourceOf, available);
  const active = (c: Context) => ingress.isOpen() && available(c);
  const adapter = createReviewDecisionAdapter(browser, reviews, active);
  const navigation = new ReviewDecisionBudget();
  app.use(`${BASE}/*`, ingress.middleware);
  app.use("/oauth/review.css", ingress.middleware);
  app.use(REVIEW_JS_PATH, ingress.middleware);
  const headers = (c: Context) => {
    for (const [key, value] of Object.entries(REVIEW_RESPONSE_HEADERS)) c.header(key, value);
  };
  const unavailable = (c: Context) => c.text("Review unavailable", 404);
  const asset = (c: Context, text: string, type: string) => {
    headers(c);
    c.header("content-type", type);
    return c.body(text);
  };
  app.get("/oauth/review.css", (c) => asset(c, REVIEW_CSS, "text/css; charset=utf-8"));
  app.get(REVIEW_JS_PATH, (c) => asset(c, REVIEW_DECISION_JS, "text/javascript; charset=utf-8"));
  if (requesterOf) {
    app.get(`${BASE}/status`, async (c) => {
      headers(c);
      const reviewId = c.req.header("x-review-handle") ?? "";
      const origin = c.req.header("origin");
      if (
        !browser.claimed() ||
        !/^[a-f0-9-]{36}$/.test(reviewId) ||
        (origin !== undefined && origin !== browser.issuer.origin)
      )
        return unavailable(c);
      const requester = await requesterOf(c);
      if (!requester || c.req.raw.signal.aborted || !active(c)) return unavailable(c);
      const status = reviews.status(reviewId, requester, browser.now());
      return status ? c.json(status) : unavailable(c);
    });
  }
  app.get(BASE, (c) => {
    headers(c);
    try {
      if (!browser.claimed()) return unavailable(c);
      const session = browser.sessionOf(c);
      if (!session) return unavailable(c);
      const release = navigation.acquire(session.sub, `inbox:${session.sub}`, browser.now());
      if (!release) return c.text("Review temporarily unavailable", 429);
      try {
        const rows = reviews.listForSession(session, browser.now());
        const forms = rows.map((row) => {
          const csrf = browser.formToken(c, `review-present:${row.reviewId}`, session);
          return `<form method="post" action="${BASE}/present">
<input type="hidden" name="review" value="${escapeHtml(row.reviewId)}">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<button type="submit">Review ${escapeHtml(row.vaultId)} / ${escapeHtml(row.path)}</button>
</form>`;
        });
        c.header(
          "content-security-policy",
          "default-src 'none'; style-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        );
        return c.html(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pending reviews</title><link rel="stylesheet" href="/oauth/review.css"></head>
<body><main><h1>Pending reviews</h1><p>Choose a comparison to inspect. Opening a review does not approve it.</p>
${forms.join("") || "<p>No pending reviews available.</p>"}</main></body></html>`);
      } finally {
        release();
      }
    } catch {
      return unavailable(c);
    }
  });
  app.post(`${BASE}/present`, async (c) => {
    headers(c);
    try {
      if (!browser.claimed() || c.req.header("origin") !== browser.issuer.origin)
        return unavailable(c);
      const session = browser.sessionOf(c);
      if (!session) return unavailable(c);
      const release = navigation.acquire(session.sub, `presentation:${session.sub}`, browser.now());
      if (!release) return c.text("Review temporarily unavailable", 429);
      try {
        if (
          !/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(c.req.header("content-type") ?? "")
        )
          return c.text("Review unavailable", 415);
        const read = await readBoundedBody(c.req.raw, { maxBytes: 1024, deadlineMs: 10_000 });
        if (!read.ok) return c.text("Review unavailable", read.status);
        const fields = new URLSearchParams(
          new TextDecoder("utf-8", { fatal: true }).decode(read.bytes),
        );
        const reviewId = fields.get("review") ?? "";
        const csrf = fields.get("csrf") ?? "";
        if (
          fields.size !== 2 ||
          !/^[a-f0-9-]{36}$/.test(reviewId) ||
          !/^[A-Za-z0-9_-]{43}$/.test(csrf) ||
          c.req.raw.signal.aborted ||
          !active(c)
        )
          return unavailable(c);
        return presentAuthenticatedReview(c, browser, reviews, reviewId, csrf, "decision");
      } finally {
        release();
      }
    } catch {
      return unavailable(c);
    }
  });
  for (const choice of ["approve", "decline"] as const) {
    app.post(`${BASE}/${choice}/options`, (c) =>
      adapter.options(c, c.req.header("x-review-handle") ?? "", choice),
    );
    app.post(`${BASE}/${choice}/finish`, (c) =>
      adapter.finish(c, c.req.header("x-review-handle") ?? "", choice),
    );
  }
  return {
    close: () => {
      ingress.close();
      navigation.close();
      adapter.close();
    },
  };
}
