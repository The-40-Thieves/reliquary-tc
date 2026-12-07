import { ReliquaryTcError } from "@the-40-thieves/reliquary-tc-shared";
import type { z } from "zod";
import type { PendingReviewStore } from "../../../auth/review-pending";
import type { PreparedWriteNoteReview } from "../../../auth/review-prepared";
import type { CallerContext } from "../../../mcp/registry";
import { withReviewNotice } from "../../../mcp/review-notice";
import { type ExactNoteReplacement, managedReviewEffectMatches } from "../../../vault/persist-note";
import type { WriteInput } from "./schemas";
import {
  observeWriteNoteConfirmation,
  type planWriteNote,
  type WriteNoteConfirmationObserver,
} from "./write-plan";

/** Optional dependency of write_note; only the managed review deployment supplies it. Holding it
 * grants nothing: a call reaches it only after ordinary planning and the native refusal.
 * `claim` must not throw once it has claimed. */
export interface ReviewedWriteExecution {
  readonly prepare: (
    ...args: Parameters<WriteNoteConfirmationObserver>
  ) => PreparedWriteNoteReview | undefined;
  readonly claim: PendingReviewStore["claimExecution"];
  readonly finish: PendingReviewStore["finishExecution"];
}

type Plan = ReturnType<typeof planWriteNote>;
type Call = { plan: Plan; input: z.infer<typeof WriteInput>; ctx: CallerContext };
type Claim = NonNullable<ReturnType<ReviewedWriteExecution["claim"]>>;
type Outcome = Parameters<ReviewedWriteExecution["finish"]>[1];
type GovernedWrite<T> = (markEffectCommitted: () => void, reviewed: ExactNoteReplacement) => T;
type Attempt<T> =
  | { outcome: "completed"; result: T }
  | { outcome: "failed"; error: unknown }
  | { outcome: "uncertain" };

/** Prepare this call exactly as admission would, then ask for its one claim. */
function claimFor(
  seam: ReviewedWriteExecution,
  plan: Plan,
  input: z.infer<typeof WriteInput>,
  ctx: CallerContext,
  now: number,
): Claim | undefined {
  const box: { prepared?: PreparedWriteNoteReview } = {};
  try {
    observeWriteNoteConfirmation(
      (observed, context) => {
        box.prepared = seam.prepare(observed, context);
      },
      plan,
      input,
      ctx,
    );
    return box.prepared ? seam.claim(box.prepared, now) : undefined;
  } catch {
    return undefined;
  }
}

/** Never throws. `failed` only while the effect marker has not fired, so no byte has changed. */
function attempt<T>(
  claim: Claim,
  plan: Plan,
  ctx: CallerContext,
  refusal: unknown,
  write: GovernedWrite<T>,
): Attempt<T> {
  const effect: { marked: boolean } = { marked: false };
  try {
    const current = {
      vaultId: plan.v.id,
      root: plan.v.root,
      rel: plan.rel,
      content: plan.scan.content,
    };
    if (!managedReviewEffectMatches(claim.effect, current))
      return { outcome: "failed", error: refusal };
    const result = write(() => {
      effect.marked = true;
      ctx.markEffectCommitted?.();
    }, claim.effect);
    return { outcome: "completed", result };
  } catch (error) {
    return effect.marked ? { outcome: "uncertain" } : { outcome: "failed", error };
  }
}

function settle(seam: ReviewedWriteExecution, claim: Claim, outcome: Outcome, now: number) {
  try {
    return seam.finish(claim, outcome, now);
  } catch {
    return "uncertain" as const;
  }
}

/** Let the observer see the refused call, then hand back the same refusal. What the observer
 * returns is at most text for the caller: the refusal stays a refusal with or without it, and a
 * failure while observing leaves it untouched. */
export function observedRefusal(
  observe: WriteNoteConfirmationObserver | undefined,
  call: Call,
  refusal: unknown,
): unknown {
  if (!observe) return refusal;
  try {
    const notice = observeWriteNoteConfirmation(observe, call.plan, call.input, call.ctx);
    return withReviewNotice(refusal, notice);
  } catch {
    return refusal;
  }
}

/** Run the governed write for a resent call whose review was approved. Undefined means no
 * claim: the caller continues to the native refusal unchanged. After a claim, `finish` runs
 * exactly once on every path and nothing is retried. */
export function executeReviewedWrite<T>(
  seam: ReviewedWriteExecution,
  call: Call,
  refusal: unknown,
  write: GovernedWrite<T>,
): { result: T } | undefined {
  const { plan, input, ctx } = call;
  const clock = ctx.now ?? Date.now;
  const claim = claimFor(seam, plan, input, ctx, clock());
  if (!claim) return undefined;
  const attempted = attempt(claim, plan, ctx, refusal, write);
  const recorded = settle(seam, claim, attempted.outcome, clock());
  if (attempted.outcome === "completed" && recorded === "completed")
    return { result: attempted.result };
  if (attempted.outcome === "failed") throw attempted.error;
  throw new ReliquaryTcError(
    "indeterminate_outcome",
    "this reviewed write may have applied its effect but did not record a result; verify state before retrying",
    { path: plan.rel },
  );
}
