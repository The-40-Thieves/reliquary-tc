import type { ExactNoteReplacement } from "../vault/persist-note";
import { MAX_REVIEW_TEXT_BYTES } from "../vault/review-text";
import type { ReviewCallerIdentity } from "./as-review-identity";

/** Private preparation data, not permission to read or execute a note. */
export interface PreparedWriteNoteReview {
  readonly caller: Readonly<ReviewCallerIdentity>;
  readonly currentCaller: () => ReviewCallerIdentity | undefined;
  /** Recheck reviewer eligibility and the current vault path policy. */
  readonly reviewerIsCurrent: (now: number) => boolean;
  readonly designationId: string;
  readonly operatorSub: string;
  /** Private in-memory operation correlation, never an execution credential. */
  readonly operationFingerprint: string;
  /** Passages server policy redacted from the proposal: the processing result, nothing else. */
  readonly policyRedactions: number;
  readonly effect: ExactNoteReplacement;
}

function boundedText(text: string, max: number): boolean {
  if (text.length > max) return false;
  const bytes = Buffer.from(text, "utf8");
  return bytes.length <= max && bytes.toString("utf8") === text;
}

function preparedIsWellFormed(prepared: PreparedWriteNoteReview): boolean {
  const {
    caller,
    effect,
    designationId,
    operatorSub,
    currentCaller,
    reviewerIsCurrent,
    operationFingerprint,
    policyRedactions,
  } = prepared;
  if (
    typeof currentCaller !== "function" ||
    typeof reviewerIsCurrent !== "function" ||
    !Number.isSafeInteger(policyRedactions) ||
    policyRedactions < 0 ||
    typeof operationFingerprint !== "string" ||
    !/^[0-9a-f]{64}$/.test(operationFingerprint) ||
    !designationId ||
    designationId.length > 128 ||
    caller.vault !== effect.vaultId ||
    ![
      caller.callerSub,
      caller.clientId,
      caller.grantId,
      caller.vault,
      caller.resource,
      operatorSub,
      effect.root,
      effect.rel,
    ].every((value) => value.length > 0 && boundedText(value, 4096)) ||
    !boundedText(effect.before, MAX_REVIEW_TEXT_BYTES) ||
    !boundedText(effect.after, MAX_REVIEW_TEXT_BYTES)
  )
    return false;
  return true;
}

export function copyPrepared(
  prepared: PreparedWriteNoteReview,
): PreparedWriteNoteReview | undefined {
  if (!preparedIsWellFormed(prepared)) return undefined;
  const {
    caller,
    effect,
    designationId,
    operatorSub,
    currentCaller,
    reviewerIsCurrent,
    operationFingerprint,
    policyRedactions,
  } = prepared;
  return Object.freeze({
    designationId,
    operatorSub,
    operationFingerprint,
    policyRedactions,
    currentCaller,
    reviewerIsCurrent,
    caller: Object.freeze({
      callerSub: caller.callerSub,
      clientId: caller.clientId,
      grantId: caller.grantId,
      vault: caller.vault,
      resource: caller.resource,
    }),
    effect: Object.freeze({
      vaultId: effect.vaultId,
      root: effect.root,
      rel: effect.rel,
      before: effect.before,
      after: effect.after,
    }),
  });
}
