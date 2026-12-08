import { observeReviewAudit, pruneReviewAudit } from "../auth/review-audit";
import { PendingReviewStore } from "../auth/review-pending";
import type { Database } from "../db/types";
import type {
  ManagedReviewMetrics,
  ReviewInvalidationCause,
} from "../metrics/managed-review-metrics";
import { hasManagedReviewOwnership, observeManagedWrites } from "../vault/managed-write-ownership";
import { initializeManagedReviewAudit } from "./managed-review-audit";

const CLEANUP_INTERVAL_MS = 15_000;

/** One private store on the managed service's authority connection. `metrics` only observes:
 * it is told what the audit committed, and nothing it does or throws reaches a review. */
export function startManagedReviewLifecycle(
  db: Database,
  root: string,
  now = Date.now,
  metrics?: ManagedReviewMetrics,
) {
  let cause: ReviewInvalidationCause = "startup_recovery";
  if (metrics)
    observeReviewAudit(db, (event, previous) => {
      metrics.auditEvent(event, previous, cause);
    });
  initializeManagedReviewAudit(db, root, now());
  cause = "request";
  /** Names why the store is being asked, for the invalidations it commits meanwhile. */
  const caused = <T>(by: ReviewInvalidationCause, run: () => T): T => {
    cause = by;
    try {
      return run();
    } finally {
      cause = "request";
    }
  };
  const store = new PendingReviewStore(db);
  let closed = false;
  try {
    metrics?.bindService(() => !closed && store.isOpenFor(db));
  } catch {
    // The service runs unobserved.
  }
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    unsubscribe();
    try {
      caused("service_close", () => store.close(now()));
    } catch {
      process.stderr.write("managed review shutdown audit unavailable\n");
    }
  };
  const cleanup = () => {
    if (closed) return;
    try {
      if (!hasManagedReviewOwnership(root)) throw new Error("managed review ownership unavailable");
      caused("sweep", () => store.expire(now()));
    } catch {
      close();
      process.stderr.write("managed review cleanup unavailable\n");
    }
  };
  const unsubscribe = observeManagedWrites(root, (paths) => {
    if (closed) return;
    try {
      caused("vault_write", () =>
        paths === undefined
          ? store.invalidateAll(now())
          : store.invalidateWritePaths(root, paths, now()),
      );
    } catch {
      close();
      process.stderr.write("managed review writer audit unavailable\n");
    }
  });
  const timer = setInterval(cleanup, CLEANUP_INTERVAL_MS).unref();
  const reap = () => {
    cleanup();
    if (closed) return 0;
    try {
      return pruneReviewAudit(db, now());
    } catch {
      close();
      process.stderr.write("managed review audit retention unavailable\n");
      return 0;
    }
  };
  const isAvailable = () => {
    if (!closed && !hasManagedReviewOwnership(root)) close();
    return !closed;
  };
  // `sweep` is the timer's own pass, for an event that ends authority between two ticks.
  return { store, close, reap, sweep: cleanup, isAvailable, isOpen: () => !closed };
}
