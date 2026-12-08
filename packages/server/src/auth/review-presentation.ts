import type { Context } from "hono";
import type { AsBrowser } from "./as-session";
import {
  REVIEW_DECISION_HEADERS,
  REVIEW_RESPONSE_HEADERS,
  renderDecisionReviewPage,
  renderReviewPage,
} from "./review-page";
import type { PendingReviewStore } from "./review-pending";

/** Private presentation adapter for an explicit same-origin browser action.
 * The review handle must be resolved by trusted delivery code. Not mounted. */
export function presentAuthenticatedReview(
  c: Context,
  browser: AsBrowser,
  reviews: PendingReviewStore,
  reviewId: string,
  csrf: string,
  mode: "read-only" | "decision" = "read-only",
): Response {
  const headers = mode === "decision" ? REVIEW_DECISION_HEADERS : REVIEW_RESPONSE_HEADERS;
  for (const [key, value] of Object.entries(headers)) c.header(key, value);
  const unavailable = () => c.text("Review unavailable", 404);
  try {
    if (
      browser.issuer.protocol !== "https:" ||
      c.req.method !== "POST" ||
      c.req.header("origin") !== browser.issuer.origin ||
      !browser.claimed()
    )
      return unavailable();
    const session = browser.sessionOf(c);
    if (!session || !browser.tokenValid(c, `review-present:${reviewId}`, csrf, session))
      return unavailable();
    const now = browser.now();
    const comparison = reviews.presentWithIdentity(reviewId, session, now);
    if (!comparison) return unavailable();
    if (mode !== "decision") return c.html(renderReviewPage(comparison, now));
    const binding = (choice: "approve" | "decline") => ({
      options: browser.formToken(c, `review-options:${choice}:${reviewId}`, session),
      finish: browser.formToken(c, `review-finish:${choice}:${reviewId}`, session),
    });
    return c.html(
      renderDecisionReviewPage(
        comparison,
        { reviewId, approve: binding("approve"), decline: binding("decline") },
        now,
      ),
    );
  } catch {
    return unavailable();
  }
}
