import {
  grantsAll,
  type PersonasConfig,
  type ServerConfig,
  type ToolVisibilityConfig,
} from "@the-40-thieves/reliquary-tc-shared";
import { resolveAsReviewCaller } from "../auth/as-review-caller";
import type { ReviewCallerIdentity } from "../auth/as-review-identity";
import { AuthRejection, type AuthRejectionReason } from "../auth/jwt";
import { asPersonaGrantMatches, narrowToTokenScopes, resolvePersona } from "../auth/persona";
import type { AuthRegistry } from "../auth/registry";
import type { TokenVerifier, VerifiedIdentity } from "../auth/verifier";
import type { Database } from "../db/types";
import { oauthTaskCaller } from "../mcp/task-owner-identity";

type AuthConfig = ServerConfig["auth"];

/** THE-520: operator-facing detail about a refused token. Never serialized to a client. */
export interface AuthRejectionDetail {
  reason: AuthRejectionReason;
  /** UNVERIFIED `sub` — the signature may be what failed. For log correlation only. */
  caller: string | null;
  expStillFuture: boolean;
}

type AuthOutcome =
  | {
      ok: true;
      caller: string | null;
      taskCaller?: string;
      authClient?: string;
      reviewCaller?: () => ReviewCallerIdentity | undefined;
      scopes: Set<string>;
      vault?: string;
      /** THE-647 item 2: set only when the token's `persona` claim resolved. `scopes`/`vault`
       *  above are ALREADY the persona's resolved values by this point — never the token's raw
       *  ones — so every downstream reader can keep using them unconditionally. */
      persona?: string;
      toolVisibility?: ToolVisibilityConfig;
      /** True iff `caller` came from a bearer token the verifier accepted (`jwt`/`oidc`); false in
       *  `auth.mode: none`, where `caller` is the fixed loopback label. Feeds write provenance. */
      verified: boolean;
      /** `auth.anonymousDiscovery: "list"`: a caller with NO token, admitted for discovery only.
       *  `scopes` are the default OAuth scopes (what the anonymous tools/list is filtered by). */
      anonymous?: true;
    }
  | {
      ok: false;
      status: 401 | 500;
      /** Client-facing message. Deliberately coarse — see `diagnosis` for the operator detail. */
      reason: string;
      /** THE-520: operator-only. Never rendered into the response. */
      diagnosis?: AuthRejectionDetail;
    };

export function bearer(header: string | undefined): string | null {
  const m = header ? /^Bearer[ \t]+(\S+)$/i.exec(header) : null;
  return m?.[1] ?? null;
}

function resolveVerifiedAuth(
  id: VerifiedIdentity,
  personas: PersonasConfig | undefined,
): AuthOutcome {
  if (id.persona === undefined) {
    return {
      ok: true,
      caller: id.caller,
      scopes: id.scopes,
      vault: id.vault,
      verified: true,
      authClient: id.clientId,
      ...(id.keyPurpose === "as" ? { taskCaller: oauthTaskCaller(id) } : {}),
    };
  }
  // A persona replaces the raw grant; AS tokens can only narrow it.
  const resolved = resolvePersona(id.persona, id.vault, personas);
  if (!resolved.ok) {
    return {
      ok: false,
      status: 401,
      reason: "invalid or expired token",
      diagnosis: { reason: "persona_denied", caller: id.caller, expStillFuture: false },
    };
  }
  const scopes =
    id.keyPurpose === "as"
      ? narrowToTokenScopes(resolved.resolution.scopes, id.scopes)
      : resolved.resolution.scopes;
  return {
    ok: true,
    caller: id.caller,
    scopes,
    ...(id.keyPurpose === "as"
      ? { taskCaller: oauthTaskCaller({ ...id, ...resolved.resolution, scopes }) }
      : {}),
    vault: resolved.resolution.vaultId,
    persona: resolved.resolution.persona,
    toolVisibility: resolved.resolution.toolVisibility,
    verified: true,
    authClient: id.clientId,
  };
}

function reviewVerifierPolicy(auth: AuthConfig): string {
  return JSON.stringify([
    auth.mode,
    auth.as?.enabled,
    auth.as?.issuer,
    auth.resource,
    auth.tokenTtlSeconds,
    auth.requireJti,
    auth.algorithms,
  ]);
}

/** Private correlation uses the listener's current policy. Changes to verifier
 * settings require a new verifier rather than reinterpreting a verified identity. */
export function createReviewIdentitySource(opts: {
  auth: AuthConfig;
  personas?: PersonasConfig | undefined;
  oauthDb?: Database | undefined;
  authRegistry?: AuthRegistry | undefined;
}) {
  if (!opts.oauthDb || !opts.authRegistry) return undefined;
  const verifiedPolicy = reviewVerifierPolicy(opts.auth);
  return {
    db: opts.oauthDb,
    registry: opts.authRegistry,
    current: () => {
      const as = opts.auth.as;
      if (!as?.enabled || reviewVerifierPolicy(opts.auth) !== verifiedPolicy) return undefined;
      return { as, personas: opts.personas };
    },
  };
}

type ReviewIdentitySource = NonNullable<ReturnType<typeof createReviewIdentitySource>>;

function reviewCallerLookup(
  source: ReviewIdentitySource,
  verified: VerifiedIdentity,
  vault: string | undefined,
  scopes: ReadonlySet<string>,
): () => ReviewCallerIdentity | undefined {
  const identity: VerifiedIdentity = {
    caller: verified.caller,
    clientId: verified.clientId,
    jti: verified.jti,
    vault: verified.vault,
    persona: verified.persona,
    keyPurpose: verified.keyPurpose,
    asResource: verified.asResource,
    asKeyId: verified.asKeyId,
    asValidUntil: verified.asValidUntil,
    scopes: new Set(verified.scopes),
  };
  const effectiveScopes = new Set(scopes);
  return () => {
    try {
      const current = source.current();
      if (
        !current ||
        (identity.persona !== undefined &&
          !asPersonaGrantMatches(
            identity.persona,
            identity.vault,
            current.personas,
            identity.scopes,
            {
              vaultId: vault,
              scopes: effectiveScopes,
            },
          ))
      )
        return undefined;
      return resolveAsReviewCaller(
        source.db,
        source.registry,
        identity,
        vault,
        [...effectiveScopes],
        current.as,
        Date.now(),
      );
    } catch {
      return undefined;
    }
  };
}

// The HTTP edge authenticates only: it verifies the token and derives caller +
// scopes. Authorization (scope/ACL/HITL) stays in registry.dispatch.
export async function resolveAuth(
  header: string | undefined,
  auth: AuthConfig,
  verifier: TokenVerifier | null,
  personas: PersonasConfig | undefined,
  reviewIdentity?: ReviewIdentitySource,
): Promise<AuthOutcome> {
  if (auth.mode === "none") {
    // Unauthenticated mode is only reachable on a loopback bind: ServerConfigSchema
    // fail-closes when HTTP is exposed on a non-loopback host with auth.mode "none".
    return { ok: true, caller: "http-local", scopes: new Set(["*"]), verified: false };
  }
  // auth.mode "jwt" or "oidc" — the only other modes the config schema admits. Both resolve through
  // `verifier`; an oidc server that reaches here without one (never true via `wireTransports`, which
  // builds it at boot or refuses to start) refuses every request rather than admitting anyone.
  const token = bearer(header);
  if (!token) return { ok: false, status: 401, reason: "missing bearer token" };
  if (!verifier) {
    return {
      ok: false,
      status: 500,
      reason: `${auth.mode} mode misconfigured: no verifier`,
    };
  }
  try {
    const verified = await verifier.verify(token);
    const outcome = resolveVerifiedAuth(verified, personas);
    const as = auth.as;
    if (outcome.ok && reviewIdentity && verified.keyPurpose === "as" && as?.enabled) {
      outcome.reviewCaller = reviewCallerLookup(
        reviewIdentity,
        verified,
        outcome.vault,
        outcome.scopes,
      );
    }
    return outcome;
  } catch (e) {
    // The message stays identical for every failure mode: an unauthenticated caller must not be
    // able to probe which check failed. The typed detail rides alongside for logs/metrics only.
    const diagnosis =
      e instanceof AuthRejection
        ? { reason: e.reason, caller: e.caller, expStillFuture: e.expStillFuture }
        : { reason: "malformed" as const, caller: null, expStillFuture: false };
    return { ok: false, status: 401, reason: "invalid or expired token", diagnosis };
  }
}

/** Read-only review status uses the same bearer verifier and current AS correlation. */
export async function resolveReviewRequester(
  header: string | undefined,
  auth: AuthConfig,
  verifier: TokenVerifier | null,
  personas: PersonasConfig | undefined,
  reviewIdentity: ReviewIdentitySource | undefined,
) {
  const result = await resolveAuth(header, auth, verifier, personas, reviewIdentity);
  if (
    !result.ok ||
    !result.verified ||
    !grantsAll([...result.scopes], ["read:notes", "write:notes"])
  )
    return undefined;
  return result.reviewCaller;
}
