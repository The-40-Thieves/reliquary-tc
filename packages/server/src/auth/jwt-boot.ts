import { readFileSync } from "node:fs";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { decodeJwt } from "jose";
import { cachedPrepare, type Database } from "../db/types";
import { enabledAs } from "./as-metadata";
import { AuthRejection } from "./jwt";
import {
  jwksWithoutAudience,
  jwksWithoutAudienceMessage,
  verifierAudience,
} from "./protected-resource";
import type { AuthRegistry } from "./registry";
import { namesABoard, vaultAudiences } from "./resource-set";
import { createTokenVerifier, type TokenVerifier, type TokenVerifierOptions } from "./verifier";

/** The missing-audience deprecation line, once per call. `buildJwtVerifier` emits it; so does a boot
 *  that builds no verifier (stdio only), which would otherwise never say it. */
export function warnJwksWithoutAudience(auth: ServerConfig["auth"]): void {
  if (jwksWithoutAudience(auth)) {
    process.stderr.write(`auth: DEPRECATED: ${jwksWithoutAudienceMessage()}\n`);
  }
}

/**
 * Refuse a coordination-board token: one naming a board's address, of a configured board or not, must
 * also name an audience of this endpoint. The audience check does not cover it alone, because a shared
 * secret binds no audience and an explicit `auth.audience` may list a board's address. Every other
 * token is left as it was, one with no `aud` included.
 */
function refusingBoardTokens(
  verifier: TokenVerifier,
  resource: string | undefined,
  audience: string | string[] | undefined,
  boards: readonly string[],
): TokenVerifier {
  if (resource === undefined) return verifier;
  const ofBoard = (a: string) => namesABoard(resource, a);
  // The names of `resource` stay this endpoint's next to an explicit `auth.audience`: the bundled
  // authorization server binds its tokens to them, whatever that setting says.
  const own = [audience, undefined].flatMap((a) => vaultAudiences(resource, a, boards));
  return {
    verify: async (token) => {
      const verified = await verifier.verify(token);
      const named = [decodeJwt(token).aud ?? []].flat();
      if (named.some(ofBoard) && !named.some((a) => own.includes(a))) {
        throw new AuthRejection("audience_mismatch", { caller: verified.caller });
      }
      return verified;
    },
  };
}

/**
 * Build the `auth.mode: jwt` bearer verifier from config, ONCE per process. The MCP HTTP edge and
 * `/metrics` are handed this same instance (see `wireTransports`), so they cannot disagree about
 * which tokens are accepted: every key source (secret, inline JWKS, `jwksFile`, `jwksUri`, registry
 * keys), the audience/issuer binding, the algorithm allowlist and `requireJti` live here and nowhere
 * else. `null` when the mode is not jwt or no key source is configured.
 *
 * THE-297: `jwksFile` loads ONCE here (file/inline only), so rotation is multiple kid'd keys in the
 * set, or a restart after replacing the file.
 *
 * `boards` are the ids of the hosted boards, whose addresses are no audience of this endpoint.
 */
export function buildJwtVerifier(
  auth: ServerConfig["auth"],
  registry?: AuthRegistry,
  oauthDb?: Database,
  boards: readonly string[] = [],
): TokenVerifier | null {
  // THE-456: bind the token audience. An explicit auth.audience wins; otherwise, when PRM is
  // configured or a JWKS verifies the tokens, default it to the canonical `resource` URI (RFC 9728
  // / MCP 2025-11-25 require a protected resource to accept only tokens whose aud is itself).
  // Undefined keeps the legacy behavior for local self-issued HS256, and for a JWKS whose operator
  // set `allowMissingAudience`.
  const audience = verifierAudience(auth);
  warnJwksWithoutAudience(auth);
  const verifier = verifierFor(auth, { audience }, registry, oauthDb);
  return verifier && refusingBoardTokens(verifier, auth.resource, audience, boards);
}

/**
 * The verifier of the coordination boards' endpoints: the key sources and rules of
 * `buildJwtVerifier`, for tokens bound to one of `audiences`, the boards' own addresses, instead of
 * the vault endpoint. They are always checked, also where `/mcp` binds no audience, and are the only
 * ones the authorization server's tokens may carry here.
 */
export function buildBoardsVerifier(
  auth: ServerConfig["auth"],
  audiences: readonly string[],
  registry?: AuthRegistry,
  oauthDb?: Database,
): TokenVerifier | null {
  const bound = { audience: [...audiences], asAudiences: audiences };
  return verifierFor(auth, bound, registry, oauthDb);
}

/** The `auth.mode: jwt` verifier over every key source `auth` configures, for the audiences in `bound`.
 *  Null in another mode, or without a key source. */
function verifierFor(
  auth: ServerConfig["auth"],
  bound: Pick<TokenVerifierOptions, "audience" | "asAudiences">,
  registry: AuthRegistry | undefined,
  oauthDb: Database | undefined,
): TokenVerifier | null {
  if (auth.mode !== "jwt") return null;
  const jwks =
    auth.jwks ??
    (auth.jwksFile
      ? (JSON.parse(readFileSync(auth.jwksFile, "utf8")) as Record<string, unknown>)
      : undefined);
  // A remote key set (`jwksUri`) is a key source on its own: leaving it out returned no verifier for
  // a config whose only key source is the URL, which the edge then reported as "no verifier".
  if (!(auth.jwtSecret || jwks || auth.jwksUri || registry)) return null;
  return createTokenVerifier({
    ...bound,
    secret: auth.jwtSecret,
    jwks,
    jwksUri: auth.jwksUri,
    algorithms: auth.algorithms,
    maxAgeSeconds: auth.tokenTtlSeconds,
    issuer: auth.issuer,
    registry,
    pendingRevocation: oauthDb
      ? (jti) =>
          Boolean(cachedPrepare(oauthDb, "SELECT 1 FROM revocation_outbox WHERE jti = ?").get(jti))
      : undefined,
    requireJti: auth.requireJti,
    // A token signed by an `as`-purpose registry key is verified only when the bundled authorization
    // server is enabled: its issuer comes from `auth.as`, the audience from `bound`, else from
    // `auth.resource`. With the AS off, no `as` key's token verifies (`issuer_mismatch`), whatever the
    // registry holds.
    asIssuer: enabledAs(auth)?.issuer,
    resource: auth.resource,
  });
}
