import type { Database } from "../db/types";
import { type SessionGuard, sessionIsCurrent } from "./as-operator-store";
import { parseAuthenticationBody, type RelyingParty, verifyAssertion } from "./as-passkey";
import { findCredential, type StoredCredential } from "./as-passkey-store";

export interface ReviewPasskeyBinding {
  readonly challenge: string;
  readonly session: Readonly<SessionGuard>;
  readonly rp: Readonly<RelyingParty>;
  readonly credentialIds: readonly string[];
  readonly expiresAt: number;
}

function sameSession(a: Readonly<SessionGuard>, b: Readonly<SessionGuard>): boolean {
  return a.idHash === b.idHash && a.sub === b.sub && a.credentialGen === b.credentialGen;
}

function sameCredential(a: StoredCredential, b: StoredCredential | undefined): boolean {
  return (
    b !== undefined &&
    a.credentialId === b.credentialId &&
    a.sub === b.sub &&
    a.publicKey === b.publicKey &&
    a.createdAt === b.createdAt &&
    a.deviceType === b.deviceType &&
    a.signCount === b.signCount
  );
}

/** Cryptographic verification only. The caller must own and consume the
 * private challenge and recheck current authority in its decision transaction.
 * This function never records a decision or advances the credential counter. */
export async function verifyReviewPasskeyAssertion(
  db: Database,
  binding: ReviewPasskeyBinding,
  session: Readonly<SessionGuard>,
  body: unknown,
  now: () => number,
) {
  try {
    const started = now();
    if (!assertionStartAllowed(db, binding, session, started)) return undefined;
    const response = parseAuthenticationBody(body);
    if (!response || !binding.credentialIds.includes(response.id)) return undefined;
    const credential = findCredential(db, response.id);
    if (!credential || credential.sub !== binding.session.sub) return undefined;
    const verified = await verifyAssertion(binding.rp, response, credential, binding.challenge);
    const current = now();
    if (!assertionCompletionAllowed(db, binding, started, current, credential)) return undefined;
    return freezeVerifiedAssertion(binding, credential, verified, current);
  } catch {
    return undefined;
  }
}

type AssertionVerification = Awaited<ReturnType<typeof verifyAssertion>>;

interface FrozenVerifiedAssertion {
  readonly session: {
    readonly idHash: SessionGuard["idHash"];
    readonly sub: SessionGuard["sub"];
    readonly credentialGen: SessionGuard["credentialGen"];
  };
  readonly verifiedAt: number;
  readonly expiresAt: number;
  readonly credential: Pick<
    StoredCredential,
    "credentialId" | "sub" | "publicKey" | "createdAt" | "deviceType" | "signCount"
  >;
  readonly newCounter: AssertionVerification["newCounter"];
  readonly backedUp: AssertionVerification["backedUp"];
}

function assertionStartAllowed(
  db: Database,
  binding: ReviewPasskeyBinding,
  session: Readonly<SessionGuard>,
  started: number,
): boolean {
  if (
    !Number.isSafeInteger(started) ||
    started < 0 ||
    !Number.isSafeInteger(binding.expiresAt) ||
    started >= binding.expiresAt ||
    !sameSession(binding.session, session) ||
    !sessionIsCurrent(db, binding.session, started)
  )
    return false;
  return true;
}

function assertionCompletionAllowed(
  db: Database,
  binding: ReviewPasskeyBinding,
  started: number,
  current: number,
  credential: StoredCredential,
): boolean {
  if (
    !Number.isSafeInteger(current) ||
    current < started ||
    current >= binding.expiresAt ||
    !sessionIsCurrent(db, binding.session, current) ||
    !sameCredential(credential, findCredential(db, credential.credentialId))
  )
    return false;
  return true;
}

function freezeVerifiedAssertion(
  binding: ReviewPasskeyBinding,
  credential: StoredCredential,
  verified: AssertionVerification,
  current: number,
): FrozenVerifiedAssertion {
  return Object.freeze({
    session: Object.freeze({
      idHash: binding.session.idHash,
      sub: binding.session.sub,
      credentialGen: binding.session.credentialGen,
    }),
    verifiedAt: current,
    expiresAt: binding.expiresAt,
    credential: Object.freeze({
      credentialId: credential.credentialId,
      sub: credential.sub,
      publicKey: credential.publicKey,
      createdAt: credential.createdAt,
      deviceType: credential.deviceType,
      signCount: credential.signCount,
    }),
    newCounter: verified.newCounter,
    backedUp: verified.backedUp,
  });
}

type VerifiedReviewAssertion = NonNullable<
  Awaited<ReturnType<typeof verifyReviewPasskeyAssertion>>
>;

/** Call only inside the authority/audit transaction after all current review
 * policy checks. Counter advancement is not a decision or approval token. */
export function advanceReviewCredentialCounter(
  db: Database,
  verified: VerifiedReviewAssertion,
  session: Readonly<SessionGuard>,
  now: number,
): boolean {
  const { credential, newCounter } = verified;
  if (
    !Number.isSafeInteger(now) ||
    now < verified.verifiedAt ||
    now >= verified.expiresAt ||
    !sameSession(session, verified.session) ||
    session.sub !== credential.sub ||
    !Number.isSafeInteger(newCounter) ||
    newCounter < 0 ||
    newCounter > 0xffffffff ||
    !sessionIsCurrent(db, verified.session, now)
  )
    return false;
  return (
    db
      .prepare(
        `UPDATE webauthn_credentials
        SET sign_count = ?, last_used_at = ?, backed_up = ?
      WHERE credential_id = ? AND sub = ? AND public_key = ?
        AND created_at = ? AND device_type = ? AND sign_count = ?
        AND (sign_count < ? OR (sign_count = 0 AND ? = 0))`,
      )
      .run(
        newCounter,
        now,
        verified.backedUp ? 1 : 0,
        credential.credentialId,
        credential.sub,
        credential.publicKey,
        credential.createdAt,
        credential.deviceType,
        credential.signCount,
        newCounter,
        newCounter,
      ).changes === 1
  );
}
