import { recoverInterruptedReviewAudit } from "../auth/review-audit";
import type { Database } from "../db/types";
import { hasManagedReviewOwnership } from "../vault/managed-write-ownership";

/** On the managed service's authority connection, before binding its listener. */
export function initializeManagedReviewAudit(db: Database, root: string, now: number): number {
  try {
    if (!hasManagedReviewOwnership(root)) throw new Error("ownership unavailable");
    db.exec("PRAGMA synchronous = FULL");
    const sync = db.prepare("PRAGMA synchronous").get() as { synchronous: number };
    const journal = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    if (sync.synchronous !== 2 || journal.journal_mode !== "wal") {
      throw new Error("durability unavailable");
    }
    return recoverInterruptedReviewAudit(db, now);
  } catch {
    throw new Error("managed review audit unavailable");
  }
}
