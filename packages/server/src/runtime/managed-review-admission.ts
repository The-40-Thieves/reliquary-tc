import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import type { PendingReviewStore } from "../auth/review-pending";
import type { ToolRegistry } from "../mcp/registry";
import { type M1Deps, registerM1Tools } from "../tools/m1";
import type { WriteNoteConfirmationObserver } from "../tools/m1/notes/write-plan";
import type { ReviewedWriteExecution } from "../tools/m1/notes/write-reviewed";
import { isManagedReviewEnabled } from "./managed-review-enabled";

type ReviewStore = Pick<PendingReviewStore, "admit" | "claimExecution" | "finishExecution">;

/** What the open review service lends the write path. Nothing a caller sends reaches it. */
interface ManagedReviewBinding {
  /** False once the review service has closed or lost its ownership. */
  readonly available: () => boolean;
  readonly prepare: ReviewedWriteExecution["prepare"];
  readonly store: ReviewStore;
}

/** The tools are registered before the transports open the review service, so the service is
 * bound late: set once it is open, read on every call, cleared when the transports close. */
export interface ManagedReviewAdmission {
  bind(binding: ManagedReviewBinding): void;
  unbind(): void;
  /** Admits a refused write_note for review. It never changes the refusal. */
  readonly observer: WriteNoteConfirmationObserver;
  readonly execution: ReviewedWriteExecution;
}

/** Undefined outside the dedicated deployment, so an ordinary server registers write_note as
 * before. Each call rechecks the current config for the vault it names; any error means off. */
function createManagedReviewAdmission(
  config: ServerConfig,
  mode: string | undefined,
): ManagedReviewAdmission | undefined {
  if (mode !== "1") return undefined;
  let bound: ManagedReviewBinding | undefined;
  const claimedFrom = new WeakMap<object, ReviewStore>();
  const live = (vaultId: string): ManagedReviewBinding | undefined => {
    try {
      const binding = bound;
      if (!binding || !isManagedReviewEnabled(config, mode, vaultId)) return undefined;
      return binding.available() ? binding : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    bind: (binding) => {
      bound = binding;
    },
    unbind: () => {
      bound = undefined;
    },
    observer: (plan, ctx) => {
      try {
        const binding = live(plan.v.id);
        const prepared = binding?.prepare(plan, ctx);
        if (binding && prepared) binding.store.admit(prepared, (ctx.now ?? Date.now)());
      } catch {
        // Not admitted. The caller's refusal is unchanged either way.
      }
    },
    execution: {
      prepare: (plan, ctx) => live(plan.v.id)?.prepare(plan, ctx),
      claim: (prepared, now) => {
        const store = live(prepared.effect.vaultId)?.store;
        const claim = store?.claimExecution(prepared, now);
        if (store && claim) claimedFrom.set(claim, store);
        return claim;
      },
      // Not gated: a claimed execution records its outcome on the store that issued the claim.
      finish: (claim, outcome, now) =>
        claimedFrom.get(claim)?.finishExecution(claim, outcome, now) ?? "uncertain",
    },
  };
}

/** Register the M1 tools; write_note gets review admission only in the dedicated deployment. */
export function registerReviewedM1Tools(
  registry: ToolRegistry,
  config: ServerConfig,
  mode: string | undefined,
  deps: M1Deps,
): ManagedReviewAdmission | undefined {
  const admission = createManagedReviewAdmission(config, mode);
  registerM1Tools(registry, deps, admission?.observer, admission?.execution);
  return admission;
}
