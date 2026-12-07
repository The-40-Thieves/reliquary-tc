import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { enabledAs } from "../auth/as-metadata";
import type { PendingReviewStore } from "../auth/review-pending";
import { type ReviewNotice, reviewPageOf } from "../mcp/review-notice";
import type { WriteNoteConfirmationObserver } from "../tools/m1/notes/write-plan";

const MAX_REMEMBERED = 128;

type Observed = Parameters<WriteNoteConfirmationObserver>;
type Prepared = Parameters<PendingReviewStore["admit"]>[0];
type Store = Pick<PendingReviewStore, "admit" | "status">;

/** One caller's one request. Another caller sending the same content never shares a key. */
function requestKey(observed: Observed): string | undefined {
  const [plan, ctx] = observed;
  const who = ctx.reviewCaller?.();
  if (!who) return undefined;
  const { callerSub, clientId, grantId, vault, resource } = who;
  return JSON.stringify([callerSub, clientId, grantId, vault, resource, plan.operationFingerprint]);
}

/** Admits a refused write_note and says what the store reports to this caller about this caller's
 * own request. It remembers review ids only, per caller and request, and never returns one. */
export function createReviewCallerStatus(config: ServerConfig) {
  const remembered = new Map<string, string>();
  const remember = (key: string, reviewId: string): void => {
    remembered.delete(key);
    remembered.set(key, reviewId);
    for (const oldest of remembered.keys()) {
      if (remembered.size <= MAX_REMEMBERED) break;
      remembered.delete(oldest);
    }
  };
  return {
    clear: (): void => {
      remembered.clear();
    },
    admit(store: Store, observed: Observed, prepared: Prepared | undefined) {
      const [, ctx] = observed;
      const now = (ctx.now ?? Date.now)();
      const admitted = prepared ? store.admit(prepared, now) : undefined;
      try {
        const key = requestKey(observed);
        const liveCaller = ctx.reviewCaller;
        if (!key || !liveCaller) return undefined;
        const before = remembered.get(key);
        if (admitted) remember(key, admitted.reviewId);
        // The store answers only the live caller the review belongs to.
        const stateOf = (reviewId: string) => store.status(reviewId, liveCaller, now)?.state;
        const pending = admitted !== undefined && stateOf(admitted.reviewId) === "pending";
        const ended = before && before !== admitted?.reviewId ? stateOf(before) : undefined;
        const earlier =
          ended === "declined" || ended === "expired" || ended === "invalidated"
            ? ended
            : undefined;
        const issuer = enabledAs(config.auth)?.issuer;
        const page = pending && issuer ? reviewPageOf(issuer) : undefined;
        if (admitted && !page) return undefined;
        if (earlier === undefined && page === undefined) return undefined;
        return { earlier, page } satisfies ReviewNotice;
      } catch {
        return undefined;
      }
    },
  };
}
