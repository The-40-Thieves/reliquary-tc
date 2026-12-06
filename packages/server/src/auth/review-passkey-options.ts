import { generateAuthenticationOptions } from "@simplewebauthn/server";
import type { Database } from "../db/types";
import { type SessionGuard, sessionIsCurrent } from "./as-operator-store";
import type { RelyingParty } from "./as-passkey";

const MAX_REVIEW_CREDENTIALS = 32;
const MAX_REVIEW_CEREMONY_MS = 120_000;

function credentialIds(db: Database, sub: string): string[] | undefined {
  const rows = db
    .prepare(
      "SELECT credential_id AS id FROM webauthn_credentials WHERE sub = ? ORDER BY credential_id LIMIT ?",
    )
    .all(sub, MAX_REVIEW_CREDENTIALS + 1) as Array<{ id: string }>;
  if (
    rows.length === 0 ||
    rows.length > MAX_REVIEW_CREDENTIALS ||
    rows.some(({ id }) => id.length === 0 || id.length > 8192)
  )
    return undefined;
  return rows.map(({ id }) => id);
}

/** Private options generation only. No login challenge, decision or write authority is created. */
export async function createReviewPasskeyOptions(
  db: Database,
  rp: RelyingParty,
  session: Readonly<SessionGuard>,
  operatorSub: string,
  deadline: number,
  now: () => number,
) {
  try {
    const guard = {
      idHash: session.idHash,
      sub: session.sub,
      credentialGen: session.credentialGen,
    };
    const started = now();
    if (
      guard.sub !== operatorSub ||
      !Number.isSafeInteger(started) ||
      started < 0 ||
      !Number.isSafeInteger(deadline) ||
      deadline <= started ||
      !sessionIsCurrent(db, guard, started)
    )
      return undefined;
    const ids = credentialIds(db, guard.sub);
    if (!ids) return undefined;
    const timeout = Math.min(MAX_REVIEW_CEREMONY_MS, deadline - started);
    const options = await generateAuthenticationOptions({
      rpID: rp.rpID,
      userVerification: "required",
      allowCredentials: ids.map((id) => ({ id })),
      timeout,
    });
    const current = now();
    if (
      !Number.isSafeInteger(current) ||
      current < started ||
      current >= started + timeout ||
      !sessionIsCurrent(db, guard, current)
    )
      return undefined;
    const remaining = credentialIds(db, guard.sub);
    if (remaining?.length !== ids.length || !ids.every((id, i) => remaining[i] === id))
      return undefined;
    const expiresAt = started + timeout;
    return { options: { ...options, timeout: expiresAt - current }, expiresAt };
  } catch {
    return undefined;
  }
}
