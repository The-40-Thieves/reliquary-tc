// What a reviewer decided since this process started, so the inbox can say what happened next.
// Memory only: no review text, no review handle and no requester identity is kept here.
import type { Database } from "../db/types";
import { type SessionGuard, sessionIsCurrent } from "./as-operator-store";
import { latestReviewEvents } from "./review-audit-read";
import type { PendingReview } from "./review-match";

const MAX_DECIDED = 200;
const MAX_DECIDED_SHOWN = 20;
const DECIDED_RETENTION_MS = 24 * 3_600_000;

type Decision = "approved" | "declined";

interface DecidedEntry {
  readonly auditId: string;
  readonly operatorSub: string;
  readonly vaultId: string;
  readonly path: string;
  readonly decision: Decision;
  readonly decidedAt: number;
}

/** One decision as shown to the operator who made it. `latest` is absent when unknown. */
export interface DecidedOutcome {
  readonly vaultId: string;
  readonly path: string;
  readonly decision: Decision;
  readonly decidedAt: number;
  readonly latest?: { readonly event: string; readonly at: number };
}

export class DecidedReviews {
  #entries: DecidedEntry[] = [];

  /** Call only after the decision's audit event has been committed. */
  record(review: PendingReview, decision: Decision, at: number): void {
    const { operatorSub, effect } = review.prepared;
    this.#entries.push(
      Object.freeze({
        auditId: review.auditId,
        operatorSub,
        vaultId: effect.vaultId,
        path: effect.rel,
        decision,
        decidedAt: at,
      }),
    );
    if (this.#entries.length > MAX_DECIDED) this.#entries = this.#entries.slice(-MAX_DECIDED);
  }

  /** The session operator's own decisions, newest first. Nothing for a session that has ended. */
  listForSession(db: Database, session: Readonly<SessionGuard>, now: number): DecidedOutcome[] {
    this.#entries = this.#entries.filter((entry) => entry.decidedAt + DECIDED_RETENTION_MS > now);
    if (!sessionIsCurrent(db, session, now)) return [];
    const own = this.#entries
      .filter((entry) => entry.operatorSub === session.sub)
      .slice(-MAX_DECIDED_SHOWN)
      .reverse();
    if (!own.length) return [];
    let latest: ReturnType<typeof latestReviewEvents> | undefined;
    try {
      latest = latestReviewEvents(
        db,
        own.map((entry) => entry.auditId),
      );
    } catch {
      // An unreadable history is reported as an unknown outcome, never as a guess.
    }
    return own.map(({ auditId, vaultId, path, decision, decidedAt }) => {
      const event = latest?.get(auditId);
      return { vaultId, path, decision, decidedAt, ...(event ? { latest: event } : {}) };
    });
  }

  clear(): void {
    this.#entries = [];
  }
}
