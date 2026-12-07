import type { Database } from "../db/types";
import { type SessionGuard, sessionIsCurrent } from "./as-operator-store";
import type { ReviewCallerIdentity } from "./as-review-identity";
import {
  appendReviewAudit,
  commitReviewAuditWith,
  type ReviewExecutionOutcome,
  reviewAuditIsApproved,
  reviewAuditIsExecuting,
} from "./review-audit";
import {
  type PendingReview,
  reviewIsCurrent,
  samePendingComparison,
  sameReviewCaller,
} from "./review-match";
import type { PreparedWriteNoteReview } from "./review-prepared";

export const EXECUTION_WINDOW_MS = 2 * 60_000;

/** A recorded approval exactly as the pending store holds it now. */
export interface ApprovedReview {
  readonly review: PendingReview;
  readonly approval: { readonly approvedAt: number; readonly expiresAt: number };
  readonly session: Readonly<SessionGuard> | undefined;
}

/** One claim, recognized by object identity. It carries the reviewed effect, never a way to
 * repeat it, and no value a client could hold. */
export interface ExecutionClaim {
  readonly reviewId: string;
  readonly effect: PreparedWriteNoteReview["effect"];
}

interface Executing {
  readonly claim: ExecutionClaim;
  readonly review: PendingReview;
  readonly startedAt: number;
}

function requestMatches(review: PendingReview, request: PreparedWriteNoteReview): boolean {
  const live = request.currentCaller();
  return (
    live !== undefined &&
    sameReviewCaller(live, request.caller) &&
    sameReviewCaller(live, review.prepared.caller) &&
    review.prepared.operationFingerprint === request.operationFingerprint &&
    samePendingComparison(review.prepared, request)
  );
}

function claimable(
  db: Database,
  candidate: ApprovedReview | undefined,
  review: PendingReview,
  request: PreparedWriteNoteReview,
  now: number,
): boolean {
  if (candidate?.review !== review || !candidate.session) return false;
  const { approvedAt, expiresAt } = candidate.approval;
  return (
    now >= approvedAt &&
    now - approvedAt < EXECUTION_WINDOW_MS &&
    now < expiresAt &&
    now < review.expiresAt &&
    reviewAuditIsApproved(db, review.auditId, review.prepared.designationId, approvedAt) &&
    reviewIsCurrent(review.prepared, now) &&
    sessionIsCurrent(db, candidate.session, now) &&
    requestMatches(review, request)
  );
}

/** Reviews claimed for execution. This records the lifecycle only: nothing here performs,
 * authorizes or retries an effect. */
export class ReviewExecutions {
  readonly #executing = new Map<string, Executing>();

  constructor(private readonly db: Database) {}

  #append(review: PendingReview, phase: "started" | ReviewExecutionOutcome, at: number): boolean {
    try {
      appendReviewAudit(this.db, {
        auditId: review.auditId,
        designationId: review.prepared.designationId,
        event: `execution_${phase}`,
        at,
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Every condition is rechecked inside the transaction that appends `execution_started`.
   * The caller must drop the review from its pending state in the same synchronous step. */
  claim(
    request: PreparedWriteNoteReview,
    now: number,
    approved: () => ApprovedReview | undefined,
  ): ExecutionClaim | undefined {
    const review = approved()?.review;
    if (!review || this.#executing.has(review.reviewId)) return undefined;
    try {
      commitReviewAuditWith(
        this.db,
        {
          auditId: review.auditId,
          designationId: review.prepared.designationId,
          event: "execution_started",
          at: now,
        },
        () => claimable(this.db, approved(), review, request, now),
      );
    } catch {
      return undefined;
    }
    const claim = Object.freeze({ reviewId: review.reviewId, effect: review.prepared.effect });
    this.#executing.set(review.reviewId, { claim, review, startedAt: now });
    return claim;
  }

  /** Spend the claim whatever happens. `recorded` is false when the audit log refused the
   * outcome; the outcome is then uncertain. */
  finish(claim: ExecutionClaim, outcome: ReviewExecutionOutcome, now: number) {
    const held = this.#executing.get(claim.reviewId);
    if (held?.claim !== claim) return undefined;
    this.#executing.delete(claim.reviewId);
    const { review } = held;
    const at = Math.max(now, held.startedAt);
    const known = outcome === "completed" || outcome === "failed" ? outcome : "uncertain";
    const recorded = this.#append(review, known, at);
    if (!recorded && known !== "uncertain") this.#append(review, "uncertain", at);
    const result: ReviewExecutionOutcome = recorded ? known : "uncertain";
    return { review, outcome: result, at, recorded };
  }

  /** End everything still executing as uncertain. True when the audit log refused any of it. */
  abandon(now: number): boolean {
    let unavailable = false;
    for (const [reviewId, held] of this.#executing) {
      this.#executing.delete(reviewId);
      if (!this.#append(held.review, "uncertain", Math.max(now, held.startedAt)))
        unavailable = true;
    }
    return unavailable;
  }

  holds(prepared: PreparedWriteNoteReview): boolean {
    for (const held of this.#executing.values()) {
      if (samePendingComparison(held.review.prepared, prepared)) return true;
    }
    return false;
  }

  status(reviewId: string, caller: ReviewCallerIdentity) {
    const held = this.#executing.get(reviewId);
    if (!held || !sameReviewCaller(caller, held.review.prepared.caller)) return undefined;
    const { auditId, prepared } = held.review;
    if (!reviewAuditIsExecuting(this.db, auditId, prepared.designationId, held.startedAt))
      return undefined;
    return { state: "executing" as const, recordedAt: held.startedAt };
  }
}
