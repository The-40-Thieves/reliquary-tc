import { createHmac, randomBytes } from "node:crypto";
import type { Database } from "../db/types";
import type { ReviewCallerIdentity } from "./as-review-identity";
import { type ReviewTerminalState, reviewAuditIsTerminal } from "./review-audit";

const RETAIN_MS = 120_000;
const MAX_TERMINAL = 100;

interface TerminalStatus {
  readonly auditId: string;
  readonly designationId: string;
  readonly callerKey: string;
  readonly state: ReviewTerminalState;
  readonly recordedAt: number;
}

/** Short lived refusal and execution outcome metadata only, never a comparison, token or
 * admission capability. */
export class TerminalReviewStatuses {
  readonly #key = randomBytes(32);
  readonly #records = new Map<string, TerminalStatus>();

  constructor(private readonly db: Database) {}

  #callerKey(caller: ReviewCallerIdentity): string {
    return createHmac("sha256", this.#key)
      .update(
        JSON.stringify([
          caller.callerSub,
          caller.clientId,
          caller.grantId,
          caller.vault,
          caller.resource,
        ]),
      )
      .digest("base64url");
  }

  expire(now: number): void {
    for (const [id, record] of this.#records) {
      if (now >= record.recordedAt + RETAIN_MS) this.#records.delete(id);
    }
  }

  remember(
    reviewId: string,
    auditId: string,
    designationId: string,
    caller: ReviewCallerIdentity,
    state: ReviewTerminalState,
    recordedAt: number,
  ): void {
    if (!Number.isSafeInteger(recordedAt + RETAIN_MS)) return;
    this.expire(recordedAt);
    if (this.#records.size >= MAX_TERMINAL) return;
    this.#records.set(reviewId, {
      auditId,
      designationId,
      callerKey: this.#callerKey(caller),
      state,
      recordedAt,
    });
  }

  status(reviewId: string, caller: ReviewCallerIdentity, now: number) {
    const record = this.#records.get(reviewId);
    if (
      !record ||
      now < record.recordedAt ||
      now >= record.recordedAt + RETAIN_MS ||
      record.callerKey !== this.#callerKey(caller) ||
      !reviewAuditIsTerminal(
        this.db,
        record.auditId,
        record.designationId,
        record.state,
        record.recordedAt,
      )
    )
      return undefined;
    return { state: record.state, recordedAt: record.recordedAt };
  }

  clear(): void {
    this.#records.clear();
  }

  close(): void {
    this.clear();
    this.#key.fill(0);
  }
}
