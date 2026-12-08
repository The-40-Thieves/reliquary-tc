import { inWriteTransaction } from "../db/txn";
import type { Database } from "../db/types";

const RETENTION_DAYS = 30;
const RETENTION_MS = RETENTION_DAYS * 86_400_000;
// A full retention window at the highest admission rate, so the cap is never reached before
// pruning frees room: one managed vault admits 10 reviews per 15 minutes, and one history holds
// at most 4 events.
export const MAX_REVIEW_AUDIT_EVENTS = 10 * 4 * 24 * 4 * RETENTION_DAYS;

export type ReviewAuditEvent =
  | "requested"
  | "approved"
  | "declined"
  | "cancelled"
  | "expired"
  | "invalidated"
  | "execution_started"
  | "execution_completed"
  | "execution_failed"
  | "execution_uncertain";

const nextEvents: Partial<Record<ReviewAuditEvent, readonly ReviewAuditEvent[]>> = {
  requested: ["approved", "declined", "cancelled", "expired", "invalidated"],
  approved: ["execution_started", "cancelled", "expired", "invalidated"],
  execution_started: ["execution_completed", "execution_failed", "execution_uncertain"],
};

type ReviewAuditObserver = (event: ReviewAuditEvent, previous?: ReviewAuditEvent) => void;
const observers = new WeakMap<Database, ReviewAuditObserver>();

/** Observation only: called after an event has committed on this connection. It decides
 * nothing, and whatever it throws is dropped. */
export function observeReviewAudit(db: Database, observer: ReviewAuditObserver): void {
  observers.set(db, observer);
}

function notify(db: Database, event: ReviewAuditEvent, previous?: ReviewAuditEvent): void {
  try {
    observers.get(db)?.(event, previous);
  } catch {
    // Never part of the audit's outcome.
  }
}

function unavailable(): never {
  throw new Error("review audit unavailable");
}

interface ReviewAuditRecord {
  auditId: string;
  designationId: string;
  event: ReviewAuditEvent;
  at: number;
}

/** Returns the event this one follows in its history. */
function appendInTransaction(
  db: Database,
  record: ReviewAuditRecord,
): ReviewAuditEvent | undefined {
  const previous = db
    .prepare(
      "SELECT designation_id, event, at FROM review_audit WHERE audit_id = ? ORDER BY id DESC LIMIT 1",
    )
    .get(record.auditId) as
    | { designation_id: string; event: ReviewAuditEvent; at: number }
    | undefined;
  if (!Number.isSafeInteger(record.at) || record.at < 0) unavailable();
  if (record.event === "requested") {
    if (previous) unavailable();
    const capacity = db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM review_audit) + COALESCE(SUM(
         CASE a.event WHEN 'requested' THEN 3 WHEN 'approved' THEN 2
           WHEN 'execution_started' THEN 1 ELSE 0 END
       ), 0) AS n
       FROM review_audit a JOIN (SELECT MAX(id) AS id FROM review_audit GROUP BY audit_id) latest
       ON a.id = latest.id`,
      )
      .get() as { n: number };
    if (capacity.n + 4 > MAX_REVIEW_AUDIT_EVENTS) unavailable();
  } else if (
    !previous ||
    previous.designation_id !== record.designationId ||
    record.at < previous.at ||
    !nextEvents[previous.event]?.includes(record.event)
  ) {
    unavailable();
  }
  const result = db
    .prepare(
      `INSERT INTO review_audit (audit_id, designation_id, event, at)
       SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM review_audit) < ?`,
    )
    .run(record.auditId, record.designationId, record.event, record.at, MAX_REVIEW_AUDIT_EVENTS);
  if (result.changes !== 1) unavailable();
  return previous?.event;
}

// Audit IDs are non-secret history identifiers, never review handles or credentials.
export function appendReviewAudit(db: Database, record: ReviewAuditRecord): void {
  commitReviewAuditWith(db, record, () => true);
}

export function reviewAuditIsRequested(
  db: Database,
  auditId: string,
  designationId: string,
  createdAt: number,
): boolean {
  return reviewAuditMatches(db, auditId, designationId, "requested", createdAt);
}

export function reviewAuditIsApproved(
  db: Database,
  auditId: string,
  designationId: string,
  approvedAt: number,
): boolean {
  return reviewAuditMatches(db, auditId, designationId, "approved", approvedAt);
}

export type ReviewRefusalState = "declined" | "cancelled" | "expired" | "invalidated";
export type ReviewExecutionOutcome = "completed" | "failed" | "uncertain";
export type ReviewTerminalState = ReviewRefusalState | ReviewExecutionOutcome;

export function reviewAuditIsExecuting(
  db: Database,
  auditId: string,
  designationId: string,
  startedAt: number,
): boolean {
  return reviewAuditMatches(db, auditId, designationId, "execution_started", startedAt);
}

export function reviewAuditIsTerminal(
  db: Database,
  auditId: string,
  designationId: string,
  state: ReviewTerminalState,
  recordedAt: number,
): boolean {
  const event: ReviewAuditEvent =
    state === "completed" || state === "failed" || state === "uncertain"
      ? `execution_${state}`
      : state;
  return reviewAuditMatches(db, auditId, designationId, event, recordedAt);
}

function reviewAuditMatches(
  db: Database,
  auditId: string,
  designationId: string,
  event: ReviewAuditEvent,
  at: number,
): boolean {
  try {
    const latest = db
      .prepare(
        "SELECT designation_id, event, at FROM review_audit WHERE audit_id = ? ORDER BY id DESC LIMIT 1",
      )
      .get(auditId) as { designation_id: string; event: ReviewAuditEvent; at: number } | undefined;
    return latest?.event === event && latest.designation_id === designationId && latest.at === at;
  } catch {
    return false;
  }
}

/** Compose an audit event with synchronous checks and changes on this same
 * authority connection. A failed check or append rolls back all changes.
 * Never invoke external effects or treat the audit event as authorization. */
export function commitReviewAuditWith(
  db: Database,
  record: ReviewAuditRecord,
  update: () => boolean,
): void {
  let previous: ReviewAuditEvent | undefined;
  try {
    inWriteTransaction(db, "review_audit", () => {
      if (!update()) unavailable();
      previous = appendInTransaction(db, record);
    });
  } catch {
    // Keep storage diagnostics and identifiers private.
    unavailable();
  }
  notify(db, record.event, previous);
}

export function pruneReviewAudit(db: Database, now: number): number {
  if (!Number.isSafeInteger(now) || now < 0) unavailable();
  return db
    .prepare(
      `DELETE FROM review_audit WHERE audit_id IN (
         SELECT a.audit_id FROM review_audit a
         JOIN (SELECT MAX(id) AS id FROM review_audit GROUP BY audit_id) latest ON a.id = latest.id
         WHERE a.at <= ? AND a.event NOT IN ('requested', 'approved', 'execution_started')
       )`,
    )
    .run(now - RETENTION_MS).changes;
}

/** Only the exclusive service startup may call this, before accepting reviews.
 * No volatile review or decision can be reconstructed from these events. */
export function recoverInterruptedReviewAudit(db: Database, now: number): number {
  if (!Number.isSafeInteger(now) || now < 0) unavailable();
  try {
    const rows = inWriteTransaction(db, "review_audit", () => {
      const rows = db
        .prepare(
          `SELECT a.audit_id, a.designation_id, a.event, a.at FROM review_audit a
         JOIN (SELECT MAX(id) AS id FROM review_audit GROUP BY audit_id) latest ON a.id = latest.id
         WHERE a.event IN ('requested', 'approved', 'execution_started')`,
        )
        .all() as Array<{
        audit_id: string;
        designation_id: string;
        event: ReviewAuditEvent;
        at: number;
      }>;
      for (const row of rows) {
        appendInTransaction(db, {
          auditId: row.audit_id,
          designationId: row.designation_id,
          event: row.event === "execution_started" ? "execution_uncertain" : "invalidated",
          at: Math.max(now, row.at),
        });
      }
      return rows;
    });
    for (const row of rows)
      notify(
        db,
        row.event === "execution_started" ? "execution_uncertain" : "invalidated",
        row.event,
      );
    return rows.length;
  } catch {
    return unavailable();
  }
}
