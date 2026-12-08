import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import type { PendingReviewStore } from "../auth/review-pending";
import type { ToolRegistry } from "../mcp/registry";
import type {
  ManagedReviewMetrics,
  ReviewAdmissionOutcome,
} from "../metrics/managed-review-metrics";
import { type M1Deps, registerM1Tools } from "../tools/m1";
import type { WriteNoteConfirmationObserver } from "../tools/m1/notes/write-plan";
import type { ReviewedWriteExecution } from "../tools/m1/notes/write-reviewed";
import { createReviewAttemptBudget } from "./managed-review-attempts";
import { createReviewCallerStatus } from "./managed-review-caller-status";
import { isManagedReviewEnabled } from "./managed-review-enabled";

type ReviewStore = Pick<
  PendingReviewStore,
  "admit" | "status" | "claimExecution" | "finishExecution"
>;

/** What the open review service lends the write path. Nothing a caller sends reaches it. */
interface ManagedReviewBinding {
  /** False once the review service has closed or lost its ownership. */
  readonly available: () => boolean;
  readonly prepare: ReviewedWriteExecution["prepare"];
  readonly store: ReviewStore;
}

/** The tools are registered before the transports open the review service, so the service is
 * bound late: set once it is open, read on every call, cleared when the transports close. */
export type ManagedReviewAdmission = NonNullable<ReturnType<typeof createManagedReviewAdmission>>;

/** Undefined outside the dedicated deployment, so an ordinary server registers write_note as
 * before. Each call rechecks the current config for the vault it names; any error means off. */
function createManagedReviewAdmission(
  config: ServerConfig,
  mode: string | undefined,
  metrics?: ManagedReviewMetrics,
) {
  if (mode !== "1") return undefined;
  /** Observation only: a metrics failure changes nothing a caller or the store sees. */
  const count = (outcome: ReviewAdmissionOutcome): void => {
    try {
      metrics?.admission(outcome);
    } catch {
      // Not counted.
    }
  };
  /** The same store, with the outcome of each admission counted. */
  const counted = (store: ReviewStore): Pick<ReviewStore, "admit" | "status"> => ({
    status: (...args) => store.status(...args),
    admit: (...args) => {
      const admitted = store.admit(...args);
      count(admitted ? (admitted.created ? "created" : "coalesced") : "not_admitted");
      return admitted;
    },
  });
  let bound: ManagedReviewBinding | undefined;
  const claimedFrom = new WeakMap<object, ReviewStore>();
  const callerStatus = createReviewCallerStatus(config);
  const withinBudget = createReviewAttemptBudget();
  const live = (vaultId: string): ManagedReviewBinding | undefined => {
    try {
      const binding = bound;
      if (!binding || !isManagedReviewEnabled(config, mode, vaultId)) return undefined;
      return binding.available() ? binding : undefined;
    } catch {
      return undefined;
    }
  };
  /** The one way to a preparation: the service is live for this vault and the caller has budget. */
  const preparing = (
    ...[plan, ctx]: Parameters<WriteNoteConfirmationObserver>
  ): ManagedReviewBinding | undefined => {
    const binding = live(plan.v.id);
    return binding && withinBudget(ctx) ? binding : undefined;
  };
  return {
    bind: (binding: ManagedReviewBinding): void => {
      bound = binding;
    },
    unbind: (): void => {
      bound = undefined;
      callerStatus.clear();
    },
    /** Admits a refused write_note for review. The call stays refused; what this returns is
     * only what the refusal text may tell the caller about its own review. */
    observer: ((plan, ctx) => {
      try {
        const binding = live(plan.v.id);
        if (!binding) return undefined;
        if (!withinBudget(ctx)) {
          count("budget");
          return undefined;
        }
        const prepared = binding.prepare(plan, ctx);
        if (!prepared) count("not_eligible");
        return callerStatus.admit(counted(binding.store), [plan, ctx], prepared);
      } catch {
        // Not admitted, or nothing to say. The caller's refusal is unchanged.
        return undefined;
      }
    }) satisfies WriteNoteConfirmationObserver,
    execution: {
      prepare: (plan, ctx) => preparing(plan, ctx)?.prepare(plan, ctx),
      claim: (prepared, now) => {
        const store = live(prepared.effect.vaultId)?.store;
        const claim = store?.claimExecution(prepared, now);
        if (store && claim) claimedFrom.set(claim, store);
        return claim;
      },
      // Not gated: a claimed execution records its outcome on the store that issued the claim.
      finish: (claim, outcome, now) =>
        claimedFrom.get(claim)?.finishExecution(claim, outcome, now) ?? "uncertain",
    } satisfies ReviewedWriteExecution,
  };
}

/** Register the M1 tools; write_note gets review admission only in the dedicated deployment. */
export function registerReviewedM1Tools(
  registry: ToolRegistry,
  config: ServerConfig,
  mode: string | undefined,
  deps: M1Deps,
): ManagedReviewAdmission | undefined {
  const admission = createManagedReviewAdmission(config, mode, deps.metrics?.managedReview);
  registerM1Tools(registry, deps, admission?.observer, admission?.execution);
  return admission;
}
