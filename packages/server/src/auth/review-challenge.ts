import type { Database } from "../db/types";
import type { SessionGuard } from "./as-operator-store";
import type { PendingReview } from "./review-match";
import type {
  ReviewPasskeyBinding,
  verifyReviewPasskeyAssertion,
} from "./review-passkey-assertion";
import type { createReviewPasskeyOptions } from "./review-passkey-options";

export interface ReviewChallenge extends ReviewPasskeyBinding {
  readonly choice: "approve" | "decline";
}

export type ReviewPasskeyOptions = NonNullable<
  Awaited<ReturnType<typeof createReviewPasskeyOptions>>
>;

export type VerifiedAssertion = NonNullable<
  Awaited<ReturnType<typeof verifyReviewPasskeyAssertion>>
>;

export function reviewChallengeOf(
  guard: Readonly<SessionGuard>,
  choice: "approve" | "decline",
  party: ReviewChallenge["rp"],
  generated: ReviewPasskeyOptions,
): ReviewChallenge {
  return Object.freeze({
    challenge: generated.options.challenge,
    session: guard,
    choice,
    rp: party,
    credentialIds: Object.freeze(generated.options.allowCredentials?.map((c) => c.id) ?? []),
    expiresAt: generated.expiresAt,
  });
}

export function sameSession(a: Readonly<SessionGuard>, b: Readonly<SessionGuard>): boolean {
  return a.idHash === b.idHash && a.sub === b.sub && a.credentialGen === b.credentialGen;
}

/** The three fields a review is bound to, frozen, without the rest of the session. */
export function boundSessionOf(session: Readonly<SessionGuard>): Readonly<SessionGuard> {
  return Object.freeze({
    idHash: session.idHash,
    sub: session.sub,
    credentialGen: session.credentialGen,
  });
}

/** The name of an account that exists and is not disabled. */
export function enabledUsername(db: Database, sub: string): string | undefined {
  const row = db
    .prepare("SELECT username FROM users WHERE sub = ? AND disabled_at IS NULL")
    .get(sub) as { username: string } | undefined;
  return row?.username;
}

/** What the inbox lists for one pending review: its handle, times, vault and path. No text. */
export function pendingInboxRow({ reviewId, createdAt, expiresAt, prepared }: PendingReview) {
  const { vaultId, rel: path } = prepared.effect;
  return { reviewId, createdAt, expiresAt, vaultId, path };
}

export const onlyReview = (reviewId: string) => (review: PendingReview) =>
  review.reviewId === reviewId;
