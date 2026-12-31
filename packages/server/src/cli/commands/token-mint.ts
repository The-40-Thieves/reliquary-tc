// THE-658 step 2: reproducible, auditable token minting.
//
// Before this, every token this deployment runs on was produced by a Python one-liner in someone's
// shell history — which is how the live tokens ended up with no `aud` claim at all, and how the
// header spacing came to be `json.dumps`'s rather than jose's. A token is a credential; producing
// one should not be an improvisation.
//
// The two refusals below are the point of the command. Both encode a failure this project has
// already paid for:
//
//   * NO AUDIENCE when the config binds one. `jwt.ts` passes `audience` to jose only when
//     configured, and jose then rejects any token lacking `aud` outright. Minting an aud-less token
//     against an audience-bound server produces a credential that is refused on first use with
//     `missing_claim` — and THE-456 makes `auth.audience` MANDATORY for a non-loopback jwt bind, so
//     that is the production shape, not an edge case.
//
//   * TTL OVERSHOOT. `auth.tokenTtlSeconds` caps a token's AGE, not its remaining life: the
//     verifier rejects any token whose `iat` is further back than the cap, however far away `exp`
//     is. A token minted with a year-long `exp` under a 24h cap therefore dies after a day while
//     LOOKING valid for a year, and the failure is a flat 401 with no hint. That exact
//     misunderstanding took the MCP plane down for five days.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { SignJWT } from "jose";
import { personaMayUse, resolvePersona } from "../../auth/persona";
import { type AuthRegistry, summarizeScopes } from "../../auth/registry";
import { openAuthRegistry } from "../../auth/registry-open";
import { isReservedPrincipal } from "../../auth/reserved-principals";
import {
  boardResources,
  namesABoard,
  resemblesABoard,
  vaultAudiences,
} from "../../auth/resource-set";
import { importSigningKey, isAsymmetricAlg } from "../../auth/signing-keys";
import { applyEnvOverlays } from "../../config/load";
import { CliError } from "../args";
import { type Cmd, resolveOrUsageExit } from "../shared";

/** The parsed `token mint` command — its shape lives in args.ts with every other command. */
export type TokenMintCmd = Cmd<"token-mint">;

/** Only the auth fields this command reads — deliberately not the whole ServerConfig. */
interface AuthShape {
  mode?: string;
  jwtSecret?: string;
  audience?: string | string[];
  resource?: string;
  tokenTtlSeconds?: number;
}

/**
 * Pull the auth block out of a config file without running the full loader.
 *
 * Reading the raw JSON rather than `loadConfig` is intentional: the loader applies defaults and
 * validation aimed at BOOTING a server (it will, for instance, refuse a non-loopback bind under
 * `auth.mode: none`), and none of that should stand between an operator and a token. What matters
 * here is only what the verifier will actually check.
 *
 * The env overlay is NOT optional, though: the project's own docs recommend `RELIQUARY_TC_JWT_SECRET`
 * over a file-resident secret ("keeps it off disk"), and `applyEnvOverlays` is the only code that
 * injects it into `auth.jwtSecret` — skip it and mint fails on the recommended deployment shape
 * with a misleading "no jwtSecret" error even though the secret is right there in the environment.
 * Reusing `applyEnvOverlays` (rather than a second hand-rolled env lookup) keeps this in the one
 * place the loader itself points at (see the `config/load.ts` comment on hand-kept duplicate lists)
 * and guarantees identical precedence — env overwrites a file-provided value — without pulling in
 * `finalizeConfig`'s validation.
 */
export function readAuthBlock(
  configPath: string,
  env: Record<string, string | undefined> = process.env,
): AuthShape {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch {
    throw new CliError(`cannot read config: ${configPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError(`config is not valid JSON: ${configPath}`);
  }
  const auth = (parsed as { auth?: AuthShape } | null)?.auth;
  const overlaid = applyEnvOverlays({ auth: auth && typeof auth === "object" ? auth : {} }, env);
  return (overlaid.auth as AuthShape) ?? {};
}

export interface MintPlan {
  claims: Record<string, unknown>;
  ttlSeconds: number;
}

/**
 * The `scopes` claim. An explicit empty --scopes means "no scopes", never "everything": only an
 * ABSENT flag means that. A remote /metrics scraper needs `--scopes admin:metrics` and no `--vault`.
 *
 * A persona token carries none: the persona's current scopes replace the claim wherever the persona
 * resolves (auth/persona.ts), and nothing that reads the claim itself may take it for a wider grant.
 */
function scopesClaim(cmd: TokenMintCmd): string[] {
  if (cmd.persona !== undefined) {
    if (cmd.scopes === undefined) return [];
    throw new CliError(
      "--scopes cannot be used with --persona: a persona token always has all scopes of its persona. " +
        "Use a persona with fewer scopes instead",
    );
  }
  if (cmd.scopes === undefined) return ["*"];
  return cmd.scopes
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Decide what to mint, or refuse. Pure, so every refusal is testable without a filesystem, a clock
 * or a signing key.
 *
 * `now` is injected in seconds since epoch.
 */
export function planMint(auth: AuthShape, cmd: TokenMintCmd, now: number): MintPlan {
  if (!cmd.sub) throw new CliError("token mint requires --sub (the caller identity)");
  if (isReservedPrincipal(cmd.sub))
    throw new CliError(
      `--sub ${cmd.sub} is reserved for the server's own callers (stdio, http-local, the CLI workers, rerun:*, internal:*): the token would share their idempotency keys, work memory and sessions. Pick another subject`,
    );
  if (auth.mode !== "jwt") {
    throw new CliError(
      `config auth.mode is "${auth.mode ?? "none"}", not "jwt" — this server would not verify a minted token`,
    );
  }
  // An explicit --aud wins; otherwise inherit whatever the server will verify against. `resource`
  // is the fallback because the verifier defaults the audience to it when PRM is configured, or a
  // JWKS verifies the tokens without `allowMissingAudience` (THE-456). Where nothing is bound the
  // extra `aud` is ignored, so a token minted from a resource-only config matches either way.
  const bound = auth.audience ?? auth.resource;
  const aud = cmd.aud ?? bound;
  if (bound && !aud) {
    throw new CliError(
      `config binds tokens to audience "${bound}" — refusing to mint without an aud claim, ` +
        "which this server would reject as missing_claim on first use",
    );
  }

  // Default to the cap when there is one: the longest lifetime the verifier will actually honour.
  const cap = auth.tokenTtlSeconds;
  const ttlSeconds = cmd.ttl ?? cap ?? 31_536_000;
  if (ttlSeconds <= 0) throw new CliError("--ttl must be a positive number of seconds");
  if (cap !== undefined && ttlSeconds > cap) {
    throw new CliError(
      `--ttl ${ttlSeconds}s exceeds auth.tokenTtlSeconds (${cap}s), which caps token AGE, not ` +
        `remaining life — the token would be refused ${cap}s after minting while its exp still ` +
        "looks valid. Lower --ttl, or raise auth.tokenTtlSeconds first.",
    );
  }

  const claims: Record<string, unknown> = {
    sub: cmd.sub,
    scopes: scopesClaim(cmd),
    iat: now,
    exp: now + ttlSeconds,
  };
  if (aud) claims.aud = aud;
  // Vault binding is what makes a token single-vault: the dispatcher compares any `vault` argument
  // against this claim (THE-267). Omitted means unbound, which on a multi-vault server is the
  // permissive case — so it is never defaulted. With a persona, omitted means the persona's first
  // vault at /mcp and any of its vaults at boards.
  if (cmd.vault) claims.vault = cmd.vault;
  if (cmd.persona !== undefined) claims.persona = cmd.persona;
  return { claims, ttlSeconds };
}

const quoted = (names: readonly string[]): string => names.map((n) => `"${n}"`).join(", ");

/** Why the config gives `persona` no grant, for the operator. */
function personaRefusal(cfg: ServerConfig, persona: string, vault: string | undefined): string {
  const personas = cfg.personas ?? {};
  if (Object.hasOwn(personas, persona))
    return `--vault ${vault} is not a vault of persona "${persona}", which has ${quoted(personas[persona]?.vaults ?? [])}`;
  const names = Object.keys(personas);
  if (names.length === 0) return `--persona ${persona}: the config has no personas`;
  return `--persona "${persona}" is not in the config's personas section, which has ${quoted(names)}`;
}

/**
 * Refuse a persona, or a board's address as the audience, that this server would refuse on first
 * use. The rules are the server's own, asked of its config. `minted` is the `aud` claim: a persona
 * token is checked for it also when it comes from the config, any other token only for --aud. An
 * audience that names no board is not checked.
 */
async function checkPersona(
  cfg: ServerConfig,
  cmd: TokenMintCmd,
  minted: string | string[] | undefined,
): Promise<void> {
  const { persona, vault } = cmd;
  if (persona !== undefined && !resolvePersona(persona, vault, cfg.personas).ok)
    throw new CliError(personaRefusal(cfg, persona, vault));
  const resource = cfg.auth.resource;
  const aud = persona === undefined ? cmd.aud : minted;
  if (resource === undefined || aud === undefined) return;
  const boards = cfg.boards?.hosted.map((b) => b.id) ?? [];
  const own = vaultAudiences(resource, cfg.auth.audience, boards);
  if (Array.isArray(aud)) {
    if (aud.every((a) => own.includes(a))) return;
    throw new CliError(
      "auth.audience lists a board's address, and a persona token is for one board or for the vault " +
        "endpoint. Choose the audience with --aud",
    );
  }
  if (own.includes(aud)) return;
  // An address that is almost a board's is a mistake.
  const almost = persona !== undefined && resemblesABoard(resource, aud);
  if (almost || namesABoard(resource, aud)) await checkBoardUse(cfg, { ...cmd, aud }, resource);
}

/** Refuse a token for the board address `cmd.aud` that the board would not take. */
async function checkBoardUse(
  cfg: ServerConfig,
  cmd: TokenMintCmd & { aud: string },
  resource: string,
): Promise<void> {
  const { aud, persona, vault } = cmd;
  const hosted = cfg.boards?.hosted ?? [];
  const board = hosted.find(({ id }) => Object.values(boardResources(resource, id)).includes(aud));
  if (board === undefined) {
    const { home, mcp } = boardResources(resource, "<id>");
    throw new CliError(
      `the audience ${aud} is not an address of a board in boards.hosted. Those are exactly ${home} and ${mcp}`,
    );
  }
  if (!cfg.transports.http.enabled)
    throw new CliError(
      "the config leaves transports.http.enabled off, and boards are served only over HTTP",
    );
  if (persona === undefined)
    throw new CliError(
      `a token for the board ${board.id} needs --persona: a board takes only tokens that name one`,
    );
  if (cfg.auth.issuer !== undefined)
    throw new CliError(
      "auth.issuer is set, so the board takes only tokens that name that issuer, and token mint " +
        "writes no iss claim. Get the token from the issuer",
    );
  if (vault !== undefined && vault !== board.vault)
    throw new CliError(
      `--vault ${vault} would bind the token to another vault than the board's, "${board.vault}"`,
    );
  // Loaded here only: no other mint needs the board rules or a vault's ACL.
  const { boardSignIn } = await import("../../boards/access");
  const { buildAcls } = await import("../../runtime/acl-build");
  const { acl, aclByVault } = buildAcls(cfg.acl, cfg.vaults);
  const { personasAt } = boardSignIn(
    resource,
    cfg.personas,
    hosted,
    (id) => aclByVault.get(id) ?? acl,
  );
  const scopes = cfg.personas?.[persona]?.scopes ?? [];
  if (!personaMayUse(personasAt, aud, { persona, vault: vault ?? null }, scopes))
    throw new CliError(
      `persona "${persona}" has no role on the board ${board.id}. It needs an agent, the vault ` +
        `"${board.vault}", and scopes and a folder ACL that let it read "${board.folder}"`,
    );
}

/**
 * Sign `claims` with the registry's active key, or with the ACTIVE key `opts.kid` names (header
 * `kid`, claim `jti`), and record the token before returning it. The header `alg` is the key's own
 * (HS256, ES256 or EdDSA). A refused `kid`, or a key whose `alg` is not in `opts.algorithms`, throws
 * before anything is signed or recorded. Exported so a test can mint through the real path without a
 * config file.
 */
export async function signAndRecord(
  registry: AuthRegistry,
  claims: Record<string, unknown>,
  opts: { kid?: string; algorithms?: readonly string[] } = {},
): Promise<string> {
  const { kid, alg, secret } = registry.signingKey({ kid: opts.kid });
  if (opts.algorithms !== undefined && !opts.algorithms.includes(alg))
    throw new CliError(
      `the key ${kid} signs with ${alg}, which auth.algorithms leaves out (it has ${opts.algorithms.join(", ")}), ` +
        "so the server would refuse the token. Make a key with `auth rotate-key --alg`, or choose one with --kid",
    );
  const jti = randomUUID();
  claims.jti = jti;
  const key = isAsymmetricAlg(alg)
    ? await importSigningKey(alg, secret)
    : new TextEncoder().encode(secret);
  const token = await new SignJWT(claims).setProtectedHeader({ alg, typ: "JWT", kid }).sign(key);
  registry.recordToken({
    jti,
    kid,
    sub: typeof claims.sub === "string" ? claims.sub : null,
    scopesSummary: summarizeScopes(claims.scopes as string[]),
    issuedAt: (claims.iat as number) * 1000,
    expiresAt: (claims.exp as number) * 1000,
  });
  return token;
}

export async function run_token_mint(cmd: TokenMintCmd): Promise<void> {
  const configPath = cmd.configPath ?? process.env.RELIQUARY_TC_CONFIG;
  if (!configPath) {
    throw new CliError("token mint needs a config path (or RELIQUARY_TC_CONFIG) to read auth from");
  }
  const auth = readAuthBlock(configPath);
  // A persona token is planned with the cap the server applies, which has a default.
  const forPersona = cmd.persona === undefined ? undefined : resolveOrUsageExit(configPath);
  const planned = forPersona ? { ...auth, tokenTtlSeconds: forPersona.auth.tokenTtlSeconds } : auth;
  const { claims, ttlSeconds } = planMint(planned, cmd, Math.floor(Date.now() / 1000));

  // Every minted token is recorded in the registry (auth.db) BEFORE it is printed, and the mint
  // fails if the record cannot be written: a token that cannot be found by jti cannot be revoked.
  // The record holds the jti and the signing kid, never the token string.
  const cfg = forPersona ?? resolveOrUsageExit(configPath);
  await checkPersona(cfg, cmd, claims.aud as string | string[] | undefined);
  // The minted token's config secret is the one read from the raw auth block (env overlay applied).
  const { registry, close } = await openAuthRegistry({
    ...cfg,
    auth: { ...cfg.auth, jwtSecret: auth.jwtSecret },
  });
  let token: string;
  try {
    // A lost registry (initialised before, auth.db now gone) refuses to sign: minting into a fresh
    // empty registry would look healthy while every earlier revocation is missing.
    const health = registry.health();
    if (health.state === "lost") throw new CliError(health.detail);
    try {
      token = await signAndRecord(registry, claims, {
        kid: cmd.kid,
        algorithms: forPersona?.auth.algorithms,
      });
    } catch (e) {
      // A refused --kid, or no key to sign with: an operator-facing message, not a stack trace.
      if (e instanceof CliError) throw e;
      throw new CliError(e instanceof Error ? e.message : String(e));
    }
  } finally {
    close();
  }

  if (cmd.json) {
    // The token on its own line in `token`, and the claims beside it so an operator can see what
    // they just created without decoding it. The SECRET is never echoed, here or anywhere.
    process.stdout.write(`${JSON.stringify({ token, claims, ttlSeconds }, null, 2)}\n`);
    return;
  }
  // Bare token on stdout so it composes: `RELIQUARY_TC_TOKEN=$(reliquary-tc token mint …)`.
  // Everything human-facing goes to stderr, which is why that redirect stays clean.
  // The empty `scopes` of a persona token would read as "may do nothing": name what applies instead.
  const grant =
    claims.persona === undefined
      ? `vault=${claims.vault ?? "(unbound)"} scopes=${JSON.stringify(claims.scopes)}`
      : `vault=${claims.vault ?? "(the persona's)"} persona=${claims.persona} scopes=(all of the persona's)`;
  process.stderr.write(
    `minted jti=${claims.jti} sub=${claims.sub} aud=${claims.aud ?? "(none)"} ${grant} ttl=${ttlSeconds}s\n`,
  );
  process.stdout.write(`${token}\n`);
}
