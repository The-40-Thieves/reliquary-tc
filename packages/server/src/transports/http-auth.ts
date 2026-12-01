import type {
  PersonasConfig,
  ServerConfig,
  ToolVisibilityConfig,
} from "@the-40-thieves/reliquary-tc-shared";
import { AuthRejection, type AuthRejectionReason } from "../auth/jwt";
import { narrowToTokenScopes, resolvePersona } from "../auth/persona";
import type { TokenVerifier } from "../auth/verifier";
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
  const m = header ? /^Bearer\s+(.+)$/i.exec(header) : null;
  return m?.[1] ?? null;
}

// The HTTP edge authenticates only: it verifies the token and derives caller +
// scopes. Authorization (scope/ACL/HITL) stays in registry.dispatch.
export async function resolveAuth(
  header: string | undefined,
  auth: AuthConfig,
  verifier: TokenVerifier | null,
  personas: PersonasConfig | undefined,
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
    const id = await verifier.verify(token);
    // THE-647 item 2: a `persona` claim resolves to an effective scope/vault/toolVisibility
    // bundle that REPLACES the token's own — never a union with it (an authorization-server token
    // is the one exception: it narrows, see below). FAILS CLOSED: an unknown
    // persona name, or a `vault` claim outside that persona's `vaults`, is refused entirely
    // rather than falling through to the token's raw (wider) grant.
    if (id.persona !== undefined) {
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
        // An authorization-server token narrows its persona to persona ∩ token scope (removal
        // only); a hand-minted persona token keeps "the persona's scopes replace the token's".
        scopes,
        ...(id.keyPurpose === "as"
          ? { taskCaller: oauthTaskCaller({ ...id, ...resolved.resolution, scopes }) }
          : {}),
        vault: resolved.resolution.vaultId,
        persona: resolved.resolution.persona,
        toolVisibility: resolved.resolution.toolVisibility,
        verified: true,
      };
    }
    return {
      ok: true,
      caller: id.caller,
      scopes: id.scopes,
      vault: id.vault,
      verified: true,
      ...(id.keyPurpose === "as" ? { taskCaller: oauthTaskCaller(id) } : {}),
    };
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
