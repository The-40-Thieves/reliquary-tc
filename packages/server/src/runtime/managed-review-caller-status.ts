import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { enabledAs } from "../auth/as-metadata";
import type { PendingReviewStore } from "../auth/review-pending";
import { type ReviewNotice, reviewPageOf } from "../mcp/review-notice";
import type { WriteNoteConfirmationObserver } from "../tools/m1/notes/write-plan";

const MAX_REMEMBERED = 128;

type Observed = Parameters<WriteNoteConfirmationObserver>;
type Prepared = Parameters<PendingReviewStore["admit"]>[0];
type Store = Pick<PendingReviewStore, "admit" | "status">;
type State = NonNullable<ReturnType<Store["status"]>>["state"];

/** One caller's one request. Another caller sending the same content never shares a key. */
function requestKey(observed: Observed): string | undefined {
  const [plan, ctx] = observed;
  const who = ctx.reviewCaller?.();
  if (!who) return undefined;
  const { callerSub, clientId, grantId, vault, resource } = who;
  return JSON.stringify([callerSub, clientId, grantId, vault, resource, plan.operationFingerprint]);
}

/** An earlier review of this identical call after which no new one is requested while the store
 * still holds its outcome. An applied write counts only while the note still holds it, or when
 * this call could not be prepared at all: reviewing it would compare the note with itself. */
function settledOf(state: State | undefined, prepared: Prepared | undefined) {
  if (state === "uncertain") return state;
  const applied = state === "completed";
  return applied && (!prepared || prepared.effect.before === prepared.effect.after)
    ? state
    : undefined;
}

/** The earlier endings a caller is told beside a possible new review. */
function toldOf(state: State | undefined) {
  return state === "declined" ||
    state === "expired" ||
    state === "invalidated" ||
    state === "failed"
    ? state
    : undefined;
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
    /** Any failure here admits nothing more and says nothing: the refusal stays as it was. */
    admit(store: Store, observed: Observed, prepared: Prepared | undefined) {
      try {
        const [, ctx] = observed;
        const now = (ctx.now ?? Date.now)();
        const key = requestKey(observed);
        const liveCaller = ctx.reviewCaller;
        // The store answers only the live caller the review belongs to.
        const stateOf = (reviewId: string) =>
          liveCaller ? store.status(reviewId, liveCaller, now)?.state : undefined;
        const before = key === undefined ? undefined : remembered.get(key);
        const settled = settledOf(before ? stateOf(before) : undefined, prepared);
        if (settled) return { earlier: settled } satisfies ReviewNotice;
        const admitted = prepared ? store.admit(prepared, now) : undefined;
        if (!key || !liveCaller) return undefined;
        if (admitted) remember(key, admitted.reviewId);
        const pending = admitted !== undefined && stateOf(admitted.reviewId) === "pending";
        const earlier = toldOf(
          before && before !== admitted?.reviewId ? stateOf(before) : undefined,
        );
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
