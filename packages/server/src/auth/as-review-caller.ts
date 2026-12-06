import { grantsAll, type ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import type { Database } from "../db/types";
import { accountBounds, narrowScopes } from "./as-account";
import { readCurrentAsClient } from "./as-cimd";
import { redirectUriAllowed } from "./as-clients";
import type { ReviewCallerIdentity } from "./as-review-identity";
import type { AuthRegistry } from "./registry";
import type { VerifiedIdentity } from "./verifier";

function readAsGrantRow(
  db: Database,
  jti: string,
  now: number,
  caller: string,
  clientId: string,
  vault: string,
  asResource: string,
  persona: VerifiedIdentity["persona"],
): { grantId: string; scope: string; redirectUri: string } | undefined {
  return db
    .prepare(
      `SELECT g.id AS grantId, g.scope, g.redirect_uri AS redirectUri FROM issued_access a
         JOIN grants g ON g.id = a.grant_id
        WHERE a.jti = ? AND a.expires_at > ? AND g.revoked_at IS NULL
          AND g.sub = ? AND g.client_id = ? AND g.vault = ? AND g.resource = ?
          AND g.persona IS ?
          AND NOT EXISTS (SELECT 1 FROM revocation_outbox r WHERE r.jti = a.jti)`,
    )
    .get(jti, now, caller, clientId, vault, asResource, persona ?? null) as
    | { grantId: string; scope: string; redirectUri: string }
    | undefined;
}

/** Internal identity correlation only. Does not authorize review, reading or writing. */
export function resolveAsReviewCaller(
  db: Database,
  registry: Pick<AuthRegistry, "health" | "isRevoked" | "verificationMaterial">,
  identity: VerifiedIdentity,
  effectiveVault: string | undefined,
  effectiveScopes: readonly string[],
  as: NonNullable<ServerConfig["auth"]["as"]>,
  now: number,
): ReviewCallerIdentity | undefined {
  const { caller, clientId, jti, vault, keyPurpose, asResource, asKeyId, asValidUntil } = identity;
  if (
    keyPurpose !== "as" ||
    !caller ||
    !clientId ||
    !jti ||
    !vault ||
    !asResource ||
    !asKeyId ||
    asValidUntil === undefined ||
    !Number.isFinite(asValidUntil) ||
    now >= asValidUntil ||
    vault !== effectiveVault
  )
    return undefined;
  try {
    if (registry.health().state !== "ok" || registry.isRevoked(jti)) return undefined;
    if (registry.verificationMaterial(asKeyId).purpose !== "as") return undefined;
    const row = readAsGrantRow(db, jti, now, caller, clientId, vault, asResource, identity.persona);
    if (!row) return undefined;
    const bounds = accountBounds(db, caller);
    if (!bounds || (bounds.vaults !== undefined && !bounds.vaults.includes(vault)))
      return undefined;
    if (
      !effectiveScopes.length ||
      !grantsAll(identity.scopes, effectiveScopes) ||
      !grantsAll(row.scope.split(/\s+/), effectiveScopes) ||
      narrowScopes(bounds, effectiveScopes).length !== effectiveScopes.length
    )
      return undefined;
    const client = readCurrentAsClient(db, as, clientId, now);
    if (!client || !redirectUriAllowed(client.redirectUris, row.redirectUri)) return undefined;
    return { callerSub: caller, clientId, grantId: row.grantId, vault, resource: asResource };
  } catch {
    return undefined;
  }
}
