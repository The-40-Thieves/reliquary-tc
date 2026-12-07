import { randomBytes, randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Database } from "../db/types";
import { inspectNoteReviewText } from "../vault/review-text";
import { type SessionGuard, sessionIsCurrent } from "./as-operator-store";
import { type RelyingParty, relyingPartyOf } from "./as-passkey";
import type { ReviewCallerIdentity } from "./as-review-identity";
import {
  appendReviewAudit,
  commitReviewAuditWith,
  type ReviewExecutionOutcome,
  type ReviewTerminalState,
  reviewAuditIsApproved,
  reviewAuditIsRequested,
} from "./review-audit";
import {
  type ApprovedReview,
  EXECUTION_WINDOW_MS,
  type ExecutionClaim,
  ReviewExecutions,
} from "./review-execution";
import {
  admissionQuotaExceeded,
  type PendingReview,
  type ReviewAdmission,
  reviewComparisonKey,
  reviewIsCurrent,
  samePendingComparison,
  sameReviewCaller,
} from "./review-match";
import {
  advanceReviewCredentialCounter,
  type ReviewPasskeyBinding,
  verifyReviewPasskeyAssertion,
} from "./review-passkey-assertion";
import { createReviewPasskeyOptions } from "./review-passkey-options";
import { copyPrepared, type PreparedWriteNoteReview } from "./review-prepared";
import { TerminalReviewStatuses } from "./review-terminal-status";

const MAX_PENDING = 50;
const REVIEW_LIFETIME_MS = 15 * 60_000;
const DECLINE_COOLDOWN_MS = 2 * 60_000;

interface ReviewChallenge extends ReviewPasskeyBinding {
  readonly choice: "approve" | "decline";
}

type ReviewPasskeyOptions = NonNullable<Awaited<ReturnType<typeof createReviewPasskeyOptions>>>;

type VerifiedAssertion = NonNullable<Awaited<ReturnType<typeof verifyReviewPasskeyAssertion>>>;

function challengeOf(
  guard: Readonly<SessionGuard>,
  choice: "approve" | "decline",
  party: ReviewChallenge["rp"],
  generated: ReviewPasskeyOptions,
): ReviewChallenge {
  return Object.freeze({
    challenge: generated.options.challenge,
    session: guard,
    choice,
    rp: party,
    credentialIds: Object.freeze(generated.options.allowCredentials?.map((c) => c.id) ?? []),
    expiresAt: generated.expiresAt,
  });
}

function sameSession(a: Readonly<SessionGuard>, b: Readonly<SessionGuard>): boolean {
  return a.idHash === b.idHash && a.sub === b.sub && a.credentialGen === b.credentialGen;
}

const only = (reviewId: string) => (review: PendingReview) => review.reviewId === reviewId;

/** Private pending lifecycle. Does not authenticate browser requests,
 * render content or authorize execution. */
export class PendingReviewStore {
  readonly #pending = new Map<string, PendingReview>();
  readonly #approved = new Map<
    string,
    { readonly approvedAt: number; readonly expiresAt: number }
  >();
  readonly #challenges = new Map<string, ReviewChallenge>();
  readonly #sessions = new Map<string, Readonly<SessionGuard>>();
  readonly #ceremonyInFlight = new Set<string>();
  // Declines inside this window can only belong to admissions inside the last
  // review lifetime plus the cooldown (at most two rolling admission windows).
  readonly #declines = new Map<string, number>();
  readonly #declineKey = randomBytes(32);
  readonly #terminal: TerminalReviewStatuses;
  readonly #executions: ReviewExecutions;
  // Keep only bounded admission metadata through the original review window.
  #admissions: ReviewAdmission[] = [];
  #lastNow = 0;
  #closed = false;

  constructor(private readonly db: Database) {
    this.#terminal = new TerminalReviewStatuses(db);
    this.#executions = new ReviewExecutions(db);
  }

  isOpenFor(db: Database): boolean {
    return !this.#closed && db === this.db;
  }

  add(prepared: PreparedWriteNoteReview, now: number): string | undefined {
    return this.admit(prepared, now)?.reviewId;
  }

  /** `created` is false when an identical outstanding review was returned, not a new one. */
  admit(
    prepared: PreparedWriteNoteReview,
    now: number,
  ): { reviewId: string; created: boolean } | undefined {
    if (this.#closed) return undefined;
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(now + REVIEW_LIFETIME_MS))
      return undefined;
    try {
      now = this.#at(
        now,
        (review) => review.prepared.caller.callerSub === prepared.caller.callerSub,
      );
      const copy = copyPrepared(prepared);
      if (!copy || !reviewIsCurrent(copy, now)) return undefined;
      if (this.#declines.size && this.#declines.has(this.#comparisonKey(copy))) return undefined;
      if (this.#executions.holds(copy)) return undefined;
      for (const existing of this.#pending.values()) {
        if (!samePendingComparison(existing.prepared, copy)) continue;
        return existing.prepared.operationFingerprint === copy.operationFingerprint &&
          this.#currentStatus(existing)
          ? { reviewId: existing.reviewId, created: false }
          : undefined;
      }
      if (this.#admissions.length >= MAX_PENDING) return undefined;
      if (admissionQuotaExceeded(this.#admissions, copy)) return undefined;
      const reviewId = randomUUID();
      const auditId = randomUUID();
      appendReviewAudit(this.db, {
        auditId,
        designationId: copy.designationId,
        event: "requested",
        at: now,
      });
      this.#pending.set(
        reviewId,
        Object.freeze({
          reviewId,
          auditId,
          prepared: copy,
          createdAt: now,
          expiresAt: now + REVIEW_LIFETIME_MS,
        }),
      );
      this.#admissions.push({
        callerSub: copy.caller.callerSub,
        vault: copy.effect.vaultId,
        expiresAt: now + REVIEW_LIFETIME_MS,
      });
      return { reviewId, created: true };
    } catch {
      return undefined;
    }
  }

  /** List only current outstanding comparisons for the designated session, without binding them. */
  listForSession(session: Readonly<SessionGuard>, now: number) {
    if (this.#closed) return [];
    try {
      now = this.#at(now, (review) => review.prepared.operatorSub === session.sub);
      if (!sessionIsCurrent(this.db, session, now)) return [];
      return [...this.#pending.values()]
        .filter(
          (review) => review.prepared.operatorSub === session.sub && this.#isRequested(review),
        )
        .map(({ reviewId, expiresAt, prepared }) => ({
          reviewId,
          expiresAt,
          vaultId: prepared.effect.vaultId,
          path: prepared.effect.rel,
        }));
    } catch {
      return [];
    }
  }

  /** A private comparison for an already authenticated designated browser session. */
  present(reviewId: string, session: Readonly<SessionGuard>, now: number) {
    if (this.#closed) return undefined;
    try {
      now = this.#at(now, only(reviewId));
      const review = this.#pending.get(reviewId);
      if (
        !review ||
        review.prepared.operatorSub !== session.sub ||
        !this.#isRequested(review) ||
        !sessionIsCurrent(this.db, session, now)
      )
        return undefined;
      // The same operator may continue on another current session; that ends the earlier ceremony.
      const bound = this.#sessions.get(reviewId);
      if (bound && !sameSession(bound, session)) {
        if (this.#ceremonyInFlight.has(reviewId)) return undefined;
        this.#challenges.delete(reviewId);
      }
      const { effect } = review.prepared;
      const before = inspectNoteReviewText(Buffer.from(effect.before, "utf8"));
      const after = inspectNoteReviewText(Buffer.from(effect.after, "utf8"));
      if (before.kind !== "text" || after.kind !== "text") return undefined;
      this.#sessions.set(
        reviewId,
        Object.freeze({
          idHash: session.idHash,
          sub: session.sub,
          credentialGen: session.credentialGen,
        }),
      );
      return {
        vaultId: effect.vaultId,
        path: effect.rel,
        before,
        after,
        expiresAt: review.expiresAt,
      };
    } catch {
      return undefined;
    }
  }

  #isRequested(review: PendingReview): boolean {
    return reviewAuditIsRequested(
      this.db,
      review.auditId,
      review.prepared.designationId,
      review.createdAt,
    );
  }

  #ceremonyStillCurrent(
    reviewId: string,
    review: PendingReview,
    guard: Readonly<SessionGuard>,
    generated: ReviewPasskeyOptions | undefined,
    current: number,
  ): generated is ReviewPasskeyOptions {
    if (
      !generated ||
      this.#closed ||
      this.#pending.get(reviewId) !== review ||
      !this.#isRequested(review) ||
      generated.expiresAt <= current ||
      !sessionIsCurrent(this.db, guard, current)
    )
      return false;
    return true;
  }

  /** Private presentation with current account labels, never grant or session identifiers. */
  presentWithIdentity(reviewId: string, session: Readonly<SessionGuard>, now: number) {
    if (this.#closed) return undefined;
    try {
      now = this.#at(now, only(reviewId));
      const review = this.#pending.get(reviewId);
      if (
        !review ||
        review.prepared.operatorSub !== session.sub ||
        !sessionIsCurrent(this.db, session, now)
      )
        return undefined;
      const nameOf = (sub: string) => {
        const row = this.db
          .prepare("SELECT username FROM users WHERE sub = ? AND disabled_at IS NULL")
          .get(sub) as { username: string } | undefined;
        return row?.username;
      };
      const requester = nameOf(review.prepared.caller.callerSub);
      const operator = nameOf(session.sub);
      if (!requester || !operator) return undefined;
      const comparison = this.present(reviewId, session, now);
      if (!comparison) return undefined;
      return { ...comparison, requester, operator, clientId: review.prepared.caller.clientId };
    } catch {
      return undefined;
    }
  }

  #currentStatus(
    review: PendingReview,
  ): { state: "pending" | "approved"; expiresAt: number } | undefined {
    const approved = this.#approved.get(review.reviewId);
    if (approved) {
      if (
        !reviewAuditIsApproved(
          this.db,
          review.auditId,
          review.prepared.designationId,
          approved.approvedAt,
        )
      )
        return undefined;
      return { state: "approved", expiresAt: approved.expiresAt };
    }
    return this.#isRequested(review)
      ? { state: "pending", expiresAt: review.expiresAt }
      : undefined;
  }

  /** Metadata only, for an already authenticated requester. Never grants permission to write. */
  status(reviewId: string, currentCaller: () => ReviewCallerIdentity | undefined, now: number) {
    if (this.#closed) return undefined;
    try {
      now = this.#at(now, only(reviewId));
      const review = this.#pending.get(reviewId);
      const caller = currentCaller();
      if (!caller) return undefined;
      if (!review)
        return (
          this.#executions.status(reviewId, caller) ?? this.#terminal.status(reviewId, caller, now)
        );
      if (!sameReviewCaller(caller, review.prepared.caller)) return undefined;
      return this.#currentStatus(review);
    } catch {
      return undefined;
    }
  }

  /** Private ceremony preparation only; no content or decision authority is returned. */
  async beginVerification(
    reviewId: string,
    session: Readonly<SessionGuard>,
    choice: "approve" | "decline",
    rp: RelyingParty,
    now: () => number,
  ) {
    if (this.#closed || (choice !== "approve" && choice !== "decline")) return undefined;
    try {
      this.#at(now(), only(reviewId));
      const review = this.#pending.get(reviewId);
      if (!review || !this.#isRequested(review) || this.#ceremonyInFlight.has(reviewId))
        return undefined;
      this.#ceremonyInFlight.add(reviewId);
      try {
        const guard = this.#sessions.get(reviewId);
        if (!guard || !sameSession(guard, session)) return undefined;
        // A new request from the bound session replaces a challenge it never used.
        this.#challenges.delete(reviewId);
        const party = Object.freeze(relyingPartyOf(review.prepared.caller.resource));
        if (party.origin !== rp.origin || party.rpID !== rp.rpID) return undefined;
        const generated = await createReviewPasskeyOptions(
          this.db,
          party,
          guard,
          review.prepared.operatorSub,
          review.expiresAt,
          now,
        );
        const current = this.#at(now(), only(reviewId));
        if (!this.#ceremonyStillCurrent(reviewId, review, guard, generated, current))
          return undefined;
        this.#challenges.set(reviewId, challengeOf(guard, choice, party, generated));
        return { ...generated.options, timeout: generated.expiresAt - current };
      } finally {
        this.#ceremonyInFlight.delete(reviewId);
      }
    } catch {
      return undefined;
    }
  }

  /** Terminal refusal, from a trusted authenticated browser session. */
  async finishDecline(
    reviewId: string,
    session: Readonly<SessionGuard>,
    body: unknown,
    now: () => number,
  ): Promise<boolean> {
    return this.#finishDecision(reviewId, session, "decline", body, now);
  }

  /** Record the verified human decision only. No operation is executed or authorized here. */
  async finishApproval(
    reviewId: string,
    session: Readonly<SessionGuard>,
    body: unknown,
    now: () => number,
  ): Promise<boolean> {
    return this.#finishDecision(reviewId, session, "approve", body, now);
  }

  async #finishDecision(
    reviewId: string,
    session: Readonly<SessionGuard>,
    choice: "approve" | "decline",
    body: unknown,
    now: () => number,
  ): Promise<boolean> {
    if (this.#closed) return false;
    try {
      this.#at(now(), only(reviewId));
      const review = this.#pending.get(reviewId);
      const challenge = this.#challenges.get(reviewId);
      if (
        !review ||
        !challenge ||
        challenge.choice !== choice ||
        !sameSession(challenge.session, session) ||
        this.#ceremonyInFlight.has(reviewId)
      )
        return false;
      this.#challenges.delete(reviewId);
      this.#ceremonyInFlight.add(reviewId);
      try {
        const verified = await verifyReviewPasskeyAssertion(this.db, challenge, session, body, now);
        const current = this.#at(now(), only(reviewId));
        if (!verified || this.#closed || this.#pending.get(reviewId) !== review) return false;
        return this.#recordDecision(reviewId, review, challenge, choice, verified, current);
      } finally {
        this.#ceremonyInFlight.delete(reviewId);
      }
    } catch {
      return false;
    }
  }

  #recordDecision(
    reviewId: string,
    review: PendingReview,
    challenge: ReviewChallenge,
    choice: "approve" | "decline",
    verified: VerifiedAssertion,
    current: number,
  ): boolean {
    const until = current + (choice === "approve" ? EXECUTION_WINDOW_MS : DECLINE_COOLDOWN_MS);
    if (!Number.isSafeInteger(until)) return false;
    const comparison = choice === "decline" ? this.#comparisonKey(review.prepared) : undefined;
    try {
      commitReviewAuditWith(
        this.db,
        {
          auditId: review.auditId,
          designationId: review.prepared.designationId,
          event: choice === "approve" ? "approved" : "declined",
          at: current,
        },
        () =>
          reviewIsCurrent(review.prepared, current) &&
          this.#isRequested(review) &&
          advanceReviewCredentialCounter(this.db, verified, challenge.session, current),
      );
    } catch {
      this.#remove(current, "invalidated", (pending) => pending === review);
      return false;
    }
    if (choice === "approve") {
      this.#approved.set(
        reviewId,
        Object.freeze({ approvedAt: current, expiresAt: Math.min(review.expiresAt, until) }),
      );
    } else {
      this.#discard(reviewId);
      this.#rememberTerminal(review, "declined", current);
      if (comparison !== undefined) this.#declines.set(comparison, until);
    }
    return true;
  }

  /** The wall clock can step back. The store's time never does, so no deadline is extended. */
  #clock(now: number): number {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("review audit unavailable");
    this.#lastNow = Math.max(this.#lastNow, now);
    this.#terminal.expire(this.#lastNow);
    return this.#lastNow;
  }

  /** The complete sweep, for the cleanup timer. Requests recheck only what they act on. */
  expire(now: number): number {
    return this.#sweep(this.#clock(now));
  }

  #at(now: number, matches: (review: PendingReview) => boolean): number {
    const at = this.#clock(now);
    this.#sweep(at, matches);
    return at;
  }

  #sweep(now: number, matches?: (review: PendingReview) => boolean): number {
    this.#admissions = this.#admissions.filter((admission) => admission.expiresAt > now);
    for (const [comparison, until] of this.#declines) {
      if (until <= now) this.#declines.delete(comparison);
    }
    for (const [id, challenge] of this.#challenges) {
      if (challenge.expiresAt <= now) this.#challenges.delete(id);
    }
    const expired = this.#remove(now, "expired");
    return (
      expired +
      this.#remove(now, "invalidated", (review) => {
        if (matches && !matches(review)) return false;
        if (!reviewIsCurrent(review.prepared, now)) return true;
        const session = this.#sessions.get(review.reviewId);
        // An ended session voids a recorded approval. An undecided review is only released, for
        // the operator's next session.
        if (session && !sessionIsCurrent(this.db, session, now)) {
          if (this.#approved.has(review.reviewId)) return true;
          this.#sessions.delete(review.reviewId);
          this.#challenges.delete(review.reviewId);
        }
        return false;
      })
    );
  }

  invalidateAll(now: number): number {
    return this.#remove(this.#clock(now), "invalidated");
  }

  /** Private cancellation from an already authenticated requester context. */
  cancel(
    reviewId: string,
    currentCaller: () => ReviewCallerIdentity | undefined,
    now: number,
  ): boolean {
    if (this.#closed) return false;
    now = this.#at(now, only(reviewId));
    const review = this.#pending.get(reviewId);
    if (!review) return false;
    try {
      const caller = currentCaller();
      if (!caller || !sameReviewCaller(caller, review.prepared.caller)) return false;
    } catch {
      return false;
    }
    return this.#remove(now, "cancelled", (pending) => pending === review) === 1;
  }

  invalidateDesignation(designationId: string, now: number): number {
    return this.#invalidateMatching(
      now,
      (review) => review.prepared.designationId === designationId,
    );
  }

  invalidateAccount(sub: string, now: number): number {
    return this.#invalidateMatching(
      now,
      (review) => review.prepared.caller.callerSub === sub || review.prepared.operatorSub === sub,
    );
  }

  /** Trusted writer notification with the server-resolved root and normalized path. */
  invalidateNote(
    target: Pick<PreparedWriteNoteReview["effect"], "vaultId" | "root" | "rel">,
    now: number,
  ): number {
    return this.#invalidateMatching(
      now,
      ({ prepared: { effect } }) =>
        effect.vaultId === target.vaultId &&
        effect.root === target.root &&
        effect.rel === target.rel,
    );
  }

  /** Writer targets are resolved by the storage layer, not supplied by a review client. */
  invalidateWritePaths(root: string, paths: readonly string[], now: number): number {
    return this.#invalidateMatching(now, ({ prepared: { effect } }) => {
      if (effect.root !== root) return false;
      const note = resolve(root, effect.rel);
      return paths.some((path) => {
        const delta = relative(path, note);
        return (
          delta === "" || (!isAbsolute(delta) && delta !== ".." && !delta.startsWith(`..${sep}`))
        );
      });
    });
  }

  #invalidateMatching(now: number, matches: (review: PendingReview) => boolean): number {
    return this.#remove(this.#clock(now), "invalidated", matches);
  }

  close(now: number): number {
    this.#closed = true;
    this.#admissions = [];
    this.#declines.clear();
    this.#declineKey.fill(0);
    this.#terminal.close();
    const at = Number.isSafeInteger(now) && now >= 0 ? now : this.#lastNow;
    // An execution still open ends as uncertain, never as a reusable approval.
    const unavailable = this.#executions.abandon(Math.max(at, this.#lastNow));
    const count = this.invalidateAll(at);
    if (unavailable) throw new Error("review audit unavailable");
    return count;
  }

  #approvedFor(request: PreparedWriteNoteReview): ApprovedReview | undefined {
    if (this.#closed) return undefined;
    for (const review of this.#pending.values()) {
      const approval = this.#approved.get(review.reviewId);
      if (
        approval &&
        review.prepared.operationFingerprint === request.operationFingerprint &&
        samePendingComparison(review.prepared, request)
      )
        return { review, approval, session: this.#sessions.get(review.reviewId) };
    }
    return undefined;
  }

  /** Claim the caller's approved review for one execution, when the caller resends the identical
   * call. The review leaves the pending state in this same step. Nothing here performs the effect. */
  claimExecution(prepared: PreparedWriteNoteReview, now: number): ExecutionClaim | undefined {
    if (this.#closed) return undefined;
    try {
      const request = copyPrepared(prepared);
      if (!request) return undefined;
      const { caller } = request;
      const at = this.#at(now, (review) => sameReviewCaller(review.prepared.caller, caller));
      const claim = this.#executions.claim(request, at, () => this.#approvedFor(request));
      if (claim) this.#discard(claim.reviewId);
      return claim;
    } catch {
      return undefined;
    }
  }

  /** Record how a claimed execution ended. Only a recorded outcome is reported as itself: an
   * unknown claim or an unavailable audit log is uncertain, and the latter closes the store. */
  finishExecution(
    claim: ExecutionClaim,
    outcome: ReviewExecutionOutcome,
    now: number,
  ): ReviewExecutionOutcome {
    const at = Number.isSafeInteger(now) && now >= 0 ? this.#clock(now) : this.#lastNow;
    const done = this.#executions.finish(claim, outcome, at);
    if (!done) return "uncertain";
    if (done.recorded) this.#rememberTerminal(done.review, done.outcome, done.at);
    else
      try {
        this.close(at);
      } catch {
        // Closed either way. Startup recovery settles a history the log could not finish.
      }
    return done.outcome;
  }

  #comparisonKey(prepared: PreparedWriteNoteReview): string {
    return reviewComparisonKey(this.#declineKey, prepared);
  }

  #discard(reviewId: string): void {
    this.#pending.delete(reviewId);
    this.#approved.delete(reviewId);
    this.#challenges.delete(reviewId);
    this.#sessions.delete(reviewId);
  }

  #rememberTerminal(review: PendingReview, state: ReviewTerminalState, now: number): void {
    if (!this.#closed)
      this.#terminal.remember(
        review.reviewId,
        review.auditId,
        review.prepared.designationId,
        review.prepared.caller,
        state,
        now,
      );
  }

  #remove(
    now: number,
    event: "expired" | "invalidated" | "cancelled",
    matches?: (review: PendingReview) => boolean,
  ): number {
    let count = 0;
    let unavailable = false;
    for (const [id, review] of this.#pending) {
      if (matches && !matches(review)) continue;
      if (event === "expired" && (this.#approved.get(id)?.expiresAt ?? review.expiresAt) > now)
        continue;
      this.#discard(id);
      count++;
      try {
        appendReviewAudit(this.db, {
          auditId: review.auditId,
          designationId: review.prepared.designationId,
          event,
          at: now,
        });
        this.#rememberTerminal(review, event, now);
      } catch {
        unavailable = true;
      }
    }
    if (unavailable) throw new Error("review audit unavailable");
    return count;
  }
}
