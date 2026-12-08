import { createHmac } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { managedReviewBaselineMatches } from "../vault/review-baseline";
import type { ReviewCallerIdentity } from "./as-review-identity";
import type { PreparedWriteNoteReview } from "./review-prepared";

const MAX_CALLER_PENDING = 3;
const MAX_VAULT_PENDING = 10;

export interface ReviewAdmission {
  readonly callerSub: string;
  readonly vault: string;
  readonly expiresAt: number;
}

export interface PendingReview {
  readonly reviewId: string;
  readonly auditId: string;
  readonly prepared: PreparedWriteNoteReview;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export function sameReviewCaller(a: ReviewCallerIdentity, b: ReviewCallerIdentity): boolean {
  return (
    a.callerSub === b.callerSub &&
    a.clientId === b.clientId &&
    a.grantId === b.grantId &&
    a.vault === b.vault &&
    a.resource === b.resource
  );
}

export function reviewIsCurrent(prepared: PreparedWriteNoteReview, now: number): boolean {
  try {
    const { currentCaller, caller } = prepared;
    const current = currentCaller();
    return (
      current !== undefined &&
      sameReviewCaller(current, caller) &&
      prepared.reviewerIsCurrent(now) &&
      managedReviewBaselineMatches(prepared.effect)
    );
  } catch {
    return false;
  }
}

export function admissionQuotaExceeded(
  admissions: readonly ReviewAdmission[],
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

export function samePendingComparison(
  a: PreparedWriteNoteReview,
  b: PreparedWriteNoteReview,
): boolean {
  return (
    a.designationId === b.designationId &&
    a.operatorSub === b.operatorSub &&
    sameReviewCaller(a.caller, b.caller) &&
    a.effect.vaultId === b.effect.vaultId &&
    a.effect.root === b.effect.root &&
    a.effect.rel === b.effect.rel &&
    a.effect.before === b.effect.before &&
    a.effect.after === b.effect.after
  );
}

/** Whether the reviewed note is one of `paths` or lies under one of them, in the same root. */
export function reviewNoteIsUnder(
  effect: PreparedWriteNoteReview["effect"],
  root: string,
  paths: readonly string[],
): boolean {
  if (effect.root !== root) return false;
  const note = resolve(root, effect.rel);
  return paths.some((path) => {
    const delta = relative(path, note);
    return delta === "" || (!isAbsolute(delta) && delta !== ".." && !delta.startsWith(`..${sep}`));
  });
}

export function reviewComparisonKey(key: Buffer, prepared: PreparedWriteNoteReview): string {
  const { caller, effect, designationId, operatorSub } = prepared;
  return createHmac("sha256", key)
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
