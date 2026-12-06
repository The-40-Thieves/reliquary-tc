import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Database } from "../db/types";
import { managedReviewBaselineMatches } from "../vault/review-baseline";
import { inspectNoteReviewText } from "../vault/review-text";
import { type SessionGuard, sessionIsCurrent } from "./as-operator-store";
import { type RelyingParty, relyingPartyOf } from "./as-passkey";
import type { ReviewCallerIdentity } from "./as-review-identity";
import {
  appendReviewAudit,
  commitReviewAuditWith,
  type ReviewRefusalState,
  reviewAuditIsApproved,
  reviewAuditIsRequested,
} from "./review-audit";
import {
  advanceReviewCredentialCounter,
  type ReviewPasskeyBinding,
  verifyReviewPasskeyAssertion,
} from "./review-passkey-assertion";
import { createReviewPasskeyOptions } from "./review-passkey-options";
import { copyPrepared, type PreparedWriteNoteReview } from "./review-prepared";
import { TerminalReviewStatuses } from "./review-terminal-status";

const MAX_CALLER_PENDING = 3;
const MAX_VAULT_PENDING = 10;
const MAX_PENDING = 50;
const REVIEW_LIFETIME_MS = 15 * 60_000;
const DECLINE_COOLDOWN_MS = 2 * 60_000;
const APPROVED_LIFETIME_MS = 2 * 60_000;

interface Admission {
  readonly callerSub: string;
  readonly vault: string;
  readonly expiresAt: number;
}

interface PendingReview {
  readonly reviewId: string;
  readonly auditId: string;
  readonly prepared: PreparedWriteNoteReview;
  readonly createdAt: number;
  readonly expiresAt: number;
}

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

function sameCaller(a: ReviewCallerIdentity, b: ReviewCallerIdentity): boolean {
  return (
    a.callerSub === b.callerSub &&
    a.clientId === b.clientId &&
    a.grantId === b.grantId &&
    a.vault === b.vault &&
    a.resource === b.resource
  );
}

function sameSession(a: Readonly<SessionGuard>, b: Readonly<SessionGuard>): boolean {
  return a.idHash === b.idHash && a.sub === b.sub && a.credentialGen === b.credentialGen;
}

function reviewIsCurrent(prepared: PreparedWriteNoteReview, now: number): boolean {
  try {
    const { currentCaller, caller } = prepared;
    const current = currentCaller();
    return (
      current !== undefined &&
      sameCaller(current, caller) &&
      prepared.reviewerIsCurrent(now) &&
      managedReviewBaselineMatches(prepared.effect)
    );
  } catch {
    return false;
  }
}

function admissionQuotaExceeded(
  admissions: readonly Admission[],
  copy: PreparedWriteNoteReview,
): boolean {
  let callers = 0;
  let vaults = 0;
  for (const existing of admissions) {
    if (existing.callerSub === copy.caller.callerSub) callers++;
    if (existing.vault === copy.effect.vaultId) vaults++;
  }
  return callers >= MAX_CALLER_PENDING || vaults >= MAX_VAULT_PENDING;
}

const only = (reviewId: string) => (review: PendingReview) => review.reviewId === reviewId;

function samePendingComparison(a: PreparedWriteNoteReview, b: PreparedWriteNoteReview): boolean {
  return (
    a.designationId === b.designationId &&
    a.operatorSub === b.operatorSub &&
    sameCaller(a.caller, b.caller) &&
    a.effect.vaultId === b.effect.vaultId &&
    a.effect.root === b.effect.root &&
    a.effect.rel === b.effect.rel &&
    a.effect.before === b.effect.before &&
    a.effect.after === b.effect.after
  );
}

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
  // Keep only bounded admission metadata through the original review window.
  #admissions: Admission[] = [];
  #lastNow = 0;
  #closed = false;

  constructor(private readonly db: Database) {
    this.#terminal = new TerminalReviewStatuses(db);
  }

  isOpenFor(db: Database): boolean {
    return !this.#closed && db === this.db;
  }

  add(prepared: PreparedWriteNoteReview, now: number): string | undefined {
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
      for (const existing of this.#pending.values()) {
        if (!samePendingComparison(existing.prepared, copy)) continue;
        return existing.prepared.operationFingerprint === copy.operationFingerprint &&
          this.#currentStatus(existing)
          ? existing.reviewId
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
      return reviewId;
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
      if (!review) return this.#terminal.status(reviewId, caller, now);
      if (!sameCaller(caller, review.prepared.caller)) return undefined;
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
    const until = current + (choice === "approve" ? APPROVED_LIFETIME_MS : DECLINE_COOLDOWN_MS);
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
      if (!caller || !sameCaller(caller, review.prepared.caller)) return false;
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
    return this.invalidateAll(Number.isSafeInteger(now) && now >= 0 ? now : this.#lastNow);
  }

  #comparisonKey(prepared: PreparedWriteNoteReview): string {
    const { caller, effect, designationId, operatorSub } = prepared;
    return createHmac("sha256", this.#declineKey)
      .update(
        JSON.stringify([
          designationId,
          operatorSub,
          caller.callerSub,
          caller.clientId,
          caller.grantId,
          caller.vault,
          caller.resource,
          effect.vaultId,
          effect.root,
          effect.rel,
          effect.before,
          effect.after,
        ]),
      )
      .digest("base64url");
  }

  #discard(reviewId: string): void {
    this.#pending.delete(reviewId);
    this.#approved.delete(reviewId);
    this.#challenges.delete(reviewId);
    this.#sessions.delete(reviewId);
  }

  #rememberTerminal(review: PendingReview, state: ReviewRefusalState, now: number): void {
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
