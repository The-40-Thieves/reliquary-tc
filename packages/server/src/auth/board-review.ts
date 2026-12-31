// Held coordination board writes, decided from the operator's browser.
//
// The board's approval gate records a held write in auth.db (board-approvals.ts). This module lets
// a signed-in operator decide it with a passkey, as the managed-review pages decide note writes, and
// lands the decision on the same board_holds row the CLI decides. Who may decide: an enabled
// account whose `users.scopes_allowed` lists `admin:board` explicitly. An unbounded account (NULL)
// does not qualify, so deciding board writes is opt-in per account. Authority is the browser
// session; an agent's bearer token carries none, so no token can decide.
//
// A ceremony is bound to one hold, one choice and one session. The passkey's signature counter is
// spent in oauth.db before the decision is applied, so one assertion decides at most once; if the
// hold was decided meanwhile (by the CLI or another page), the decision is refused.
import { writeEvent } from "../audit";
import { inWriteTransaction } from "../db/txn";
import type { Database } from "../db/types";
import { allowedList } from "./as-account";
import type { SessionGuard } from "./as-operator-store";
import type { RelyingParty } from "./as-passkey";
import {
  type BoardHold,
  type BoardHoldCount,
  boardDecisionEvent,
  countBoardHolds,
  type DecidedBoardHold,
  decideBoardHold,
  listBoardHolds,
  openBoardHold,
} from "./board-approvals";
import {
  boundSessionOf,
  type ReviewChallenge,
  reviewChallengeOf,
  sameSession,
} from "./review-challenge";
import {
  advanceReviewCredentialCounter,
  verifyReviewPasskeyAssertion,
} from "./review-passkey-assertion";
import { createReviewPasskeyOptions } from "./review-passkey-options";

/** The account scope bound that lets an operator decide held board writes. */
export const BOARD_REVIEW_SCOPE = "admin:board";
/** How long a ceremony may take, from options to finish. */
const CEREMONY_MS = 120_000;
/** Holds on one page of the list. */
const PAGE_SIZE = 50;

type Choice = "approve" | "decline";

/** One page of waiting holds, decided ones included, oldest first. */
export interface BoardHoldPage {
  holds: BoardHold[];
  /** Whether holds follow this page. */
  more: boolean;
  /** Waiting holds per sender, over every page. */
  senders: BoardHoldCount[];
}

/** True when a scope bound lists `admin:board` by name. No bound (unbounded) does not grant it. */
export const boundAllowsBoardReview = (scopes: readonly string[] | null | undefined): boolean =>
  scopes?.includes(BOARD_REVIEW_SCOPE) ?? false;

/** True when `sub` is an enabled account whose scope bound lists `admin:board` explicitly. */
export function mayDecideBoardHolds(oauthDb: Database, sub: string): boolean {
  const row = oauthDb
    .prepare("SELECT scopes_allowed FROM users WHERE sub = ? AND disabled_at IS NULL")
    .get(sub) as { scopes_allowed: string | null } | undefined;
  return boundAllowsBoardReview(allowedList(row?.scopes_allowed ?? null));
}

export class BoardReviewDecisions {
  readonly #challenges = new Map<string, ReviewChallenge>();

  constructor(
    private readonly oauthDb: Database,
    private readonly holdsDb: Database,
    private readonly rp: RelyingParty,
    /** cache.db, whose event_log takes the audit event of each decision. */
    private readonly auditDb: Database,
  ) {}

  /** Holds that count toward their senders' limits, for an operator who may decide them; otherwise
   *  undefined. The page starts after the hold `after`. */
  waiting(
    session: Readonly<SessionGuard>,
    now: number,
    after?: Pick<BoardHold, "heldAt" | "ref">,
  ): BoardHoldPage | undefined {
    if (!mayDecideBoardHolds(this.oauthDb, session.sub)) return undefined;
    const holds = listBoardHolds(this.holdsDb, {
      now,
      limit: PAGE_SIZE + 1,
      ...(after ? { after } : {}),
    });
    return {
      holds: holds.slice(0, PAGE_SIZE),
      more: holds.length > PAGE_SIZE,
      senders: countBoardHolds(this.holdsDb, now),
    };
  }

  /** One hold awaiting a decision, for an operator who may decide it. */
  held(ref: string, session: Readonly<SessionGuard>, now: number): BoardHold | undefined {
    if (!mayDecideBoardHolds(this.oauthDb, session.sub)) return undefined;
    return openBoardHold(this.holdsDb, ref, now);
  }

  /** Passkey options for deciding `ref`. No decision is recorded here. */
  async beginVerification(
    ref: string,
    session: Readonly<SessionGuard>,
    choice: Choice,
    rp: RelyingParty,
    now: () => number,
  ) {
    if (rp.origin !== this.rp.origin || rp.rpID !== this.rp.rpID) return undefined;
    try {
      const started = now();
      if (!this.held(ref, session, started)) return undefined;
      const guard = boundSessionOf(session);
      const generated = await createReviewPasskeyOptions(
        this.oauthDb,
        this.rp,
        guard,
        session.sub,
        started + CEREMONY_MS,
        now,
      );
      if (!generated) return undefined;
      // A new request replaces a challenge the same operator never used for this hold.
      this.#challenges.set(
        this.#key(session.sub, ref),
        reviewChallengeOf(guard, choice, this.rp, generated),
      );
      return generated.options;
    } catch {
      return undefined;
    }
  }

  /** Verify the passkey assertion and approve the hold. False when nothing was decided. */
  finishApproval(ref: string, session: Readonly<SessionGuard>, body: unknown, now: () => number) {
    return this.#finish(ref, session, "approve", body, now);
  }

  /** Verify the passkey assertion and deny the hold. False when nothing was decided. */
  finishDecline(ref: string, session: Readonly<SessionGuard>, body: unknown, now: () => number) {
    return this.#finish(ref, session, "decline", body, now);
  }

  async #finish(
    ref: string,
    session: Readonly<SessionGuard>,
    choice: Choice,
    body: unknown,
    now: () => number,
  ): Promise<boolean> {
    const key = this.#key(session.sub, ref);
    const challenge = this.#challenges.get(key);
    this.#challenges.delete(key);
    if (!challenge || challenge.choice !== choice || !sameSession(challenge.session, session))
      return false;
    try {
      const verified = await verifyReviewPasskeyAssertion(
        this.oauthDb,
        challenge,
        session,
        body,
        now,
      );
      if (!verified) return false;
      const at = now();
      if (!this.held(ref, session, at)) return false;
      const spent = inWriteTransaction(this.oauthDb, "board_review", () =>
        advanceReviewCredentialCounter(this.oauthDb, verified, challenge.session, at),
      );
      if (!spent) return false;
      const decided = decideBoardHold(this.holdsDb, ref, choice === "approve" ? "allow" : "deny", {
        by: session.sub,
        how: "browser",
        now,
      });
      this.#audit(decided);
      return true;
    } catch {
      return false;
    }
  }

  /** The decision is already recorded in auth.db, so a failure here is reported, not returned. */
  #audit(decided: DecidedBoardHold): void {
    try {
      writeEvent(this.auditDb, boardDecisionEvent(decided));
    } catch (e) {
      process.stderr.write(
        `board review: ${decided.ref} was decided, but the audit event was not recorded: ${e instanceof Error ? e.message : String(e)}\n`,
      );
    }
  }

  #key(sub: string, ref: string): string {
    return `${sub}\n${ref}`;
  }
}
