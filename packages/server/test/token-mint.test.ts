// THE-658 step 2: mint tooling, and specifically its two refusals.
//
// Both refusals encode a failure this deployment has already paid for, so they are asserted on the
// MESSAGE as well as the throw — a refusal that does not say which knob to turn just moves the
// confusion somewhere else.
//
// `planMint` is pure and takes `now`, so every case below runs with no filesystem, no clock and no
// signing key. Only the two end-to-end tests touch jose, to prove the plan is actually what gets
// signed — a planner that agrees with itself and disagrees with the token is the failure mode that
// would make all the rest of this vacuous.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeJwt, jwtVerify } from "jose";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildBoardsVerifier, buildJwtVerifier } from "../src/auth/jwt-boot";
import { openAuthRegistry } from "../src/auth/registry-open";
import { allBoardResources } from "../src/auth/resource-set";
import { parseCliArgs } from "../src/cli/args";
import { run_auth } from "../src/cli/commands/auth";
import {
  planMint,
  readAuthBlock,
  run_token_mint,
  type TokenMintCmd,
} from "../src/cli/commands/token-mint";
import { resolveServeConfig } from "../src/cli/resolve-config";
import { BOARD, HOME, MCP, OTHER, R } from "./boards-harness";
import { makeTempDir, rmTemp } from "./tmp";

// THE-685: every mkdtempSync here was previously never removed — measured leaking on Linux and
// accumulating unbounded in %TEMP% on Windows, which never reaps it. Route them through one tracked
// helper and remove best-effort in afterEach: a cleanup that THROWS would fail the suite in
// teardown with every assertion passing, the exact shape PR #627 exists to remove.
const tmpDirs: string[] = [];
const tmpDir = (prefix: string): string => {
  const d = makeTempDir(prefix);
  tmpDirs.push(d);
  return d;
};
// afterAll, not afterEach: a fixture created at DESCRIBE scope (maintenance-traces does this) is
// built once for the whole block, and an afterEach would delete it out from under the second test
// in that block. afterAll is correct whatever the scope; the dirs simply live until the file ends.
afterAll(() => {
  for (const d of tmpDirs.splice(0)) {
    try {
      rmTemp(d);
    } catch {
      // Best-effort: a leaked dir is cheaper than a teardown failure.
    }
  }
});

const NOW = 1_800_000_000;
const SECRET = "test-only-secret-not-a-real-credential-0123456789";

const jwtAuth = (extra: Record<string, unknown> = {}) => ({
  mode: "jwt",
  jwtSecret: SECRET,
  ...extra,
});
const cmd = (over: Partial<TokenMintCmd> = {}): TokenMintCmd => ({
  kind: "token-mint",
  sub: "cave-agents",
  ...over,
});

describe("planMint — refusals", () => {
  it("refuses without --sub, because an unattributable token is the thing to avoid", () => {
    expect(() => planMint(jwtAuth(), { kind: "token-mint" }, NOW)).toThrow(/--sub/);
  });

  it("refuses when the config is not in jwt mode — the token would never be verified", () => {
    expect(() => planMint({ mode: "none" }, cmd(), NOW)).toThrow(/not "jwt"/);
  });

  it("plans a mint with no auth.jwtSecret: the registry's keys sign, and signing refuses if it has none", () => {
    // The configured secret is optional once a registry key exists (the `config` kid can be
    // retired and the secret removed), so the "nothing to sign with" refusal is made where the key
    // is chosen (registry.signingKey), not here. See auth-rotation-grace.test.ts.
    expect(planMint({ mode: "jwt" }, cmd(), NOW).claims.sub).toBe("cave-agents");
  });

  it("refuses an aud-less mint when the config BINDS an audience (the THE-456 trap)", () => {
    // jwt.ts passes `audience` to jose only when configured, and jose then rejects any token with
    // no aud claim. Minting one anyway produces a credential refused on first use with
    // missing_claim — which is exactly how the live tokens came to be aud-less.
    expect(() =>
      planMint(jwtAuth({ audience: "http://reliquary-tc:8765" }), cmd({ aud: "" }), NOW),
    ).toThrow(/missing_claim/);
  });

  it("refuses a --ttl above auth.tokenTtlSeconds, naming the AGE-vs-remaining-life distinction", () => {
    // The five-day outage: tokenTtlSeconds caps a token's AGE, so a year-long exp under a 24h cap
    // dies after a day while still LOOKING valid for a year.
    expect(() =>
      planMint(jwtAuth({ tokenTtlSeconds: 86_400 }), cmd({ ttl: 31_536_000 }), NOW),
    ).toThrow(/caps token AGE, not remaining life/);
  });

  it("refuses a non-positive --ttl", () => {
    expect(() => planMint(jwtAuth(), cmd({ ttl: 0 }), NOW)).toThrow(/positive/);
  });
});

describe("planMint — what it produces", () => {
  it("inherits the configured audience rather than making the operator repeat it", () => {
    const { claims } = planMint(jwtAuth({ audience: "http://reliquary-tc:8765" }), cmd(), NOW);
    expect(claims.aud).toBe("http://reliquary-tc:8765");
  });

  it("falls back to auth.resource, because createHttpApp defaults the audience to it", () => {
    // THE-456: with PRM configured and no explicit audience, the verifier binds to `resource`. A
    // token minted from such a config must match that, or it is refused by a server whose config
    // never mentions `audience` at all.
    const { claims } = planMint(jwtAuth({ resource: "https://mcp.example.com" }), cmd(), NOW);
    expect(claims.aud).toBe("https://mcp.example.com");
  });

  it("lets an explicit --aud win over the config", () => {
    const { claims } = planMint(jwtAuth({ audience: "http://a" }), cmd({ aud: "http://b" }), NOW);
    expect(claims.aud).toBe("http://b");
  });

  it("omits aud entirely when nothing binds one — loopback HS256 stays legal", () => {
    const { claims } = planMint(jwtAuth(), cmd(), NOW);
    expect(claims).not.toHaveProperty("aud");
  });

  it("defaults the ttl to the cap: the longest life the verifier will honour", () => {
    const { ttlSeconds, claims } = planMint(jwtAuth({ tokenTtlSeconds: 3600 }), cmd(), NOW);
    expect(ttlSeconds).toBe(3600);
    expect(claims.exp).toBe(NOW + 3600);
    expect(claims.iat).toBe(NOW);
  });

  it("treats an empty --scopes as NO scopes, not as absent", () => {
    // An explicit empty list is honoured as empty (no scopes); only an absent flag means "everything". Getting
    // this backwards would silently hand a scrape credential full vault access.
    expect(planMint(jwtAuth(), cmd({ scopes: "" }), NOW).claims.scopes).toEqual([]);
    expect(planMint(jwtAuth(), cmd(), NOW).claims.scopes).toEqual(["*"]);
    expect(planMint(jwtAuth(), cmd({ scopes: "read:notes, search" }), NOW).claims.scopes).toEqual([
      "read:notes",
      "search",
    ]);
  });

  it("only sets `vault` when asked — an unbound token is the multi-vault default", () => {
    expect(planMint(jwtAuth(), cmd(), NOW).claims).not.toHaveProperty("vault");
    expect(planMint(jwtAuth(), cmd({ vault: "main" }), NOW).claims.vault).toBe("main");
  });
});

describe("planMint: --persona", () => {
  it("writes the persona claim with no scopes: the persona's own apply where it resolves", () => {
    const { claims } = planMint(jwtAuth(), cmd({ persona: "writer" }), NOW);
    expect(claims).toMatchObject({ persona: "writer", scopes: [] });
    expect(claims).not.toHaveProperty("vault");
  });

  it.each(["read:notes", ""])("refuses --scopes %j beside it, naming the way out", (scopes) => {
    expect(() => planMint(jwtAuth(), cmd({ persona: "writer", scopes }), NOW)).toThrow(
      /--scopes.*persona with fewer scopes/,
    );
  });

  it("writes no persona claim without it", () => {
    expect(planMint(jwtAuth(), cmd(), NOW).claims).not.toHaveProperty("persona");
  });
});

describe("readAuthBlock", () => {
  const write = (body: string): string => {
    const dir = tmpDir("tc-mint-");
    const p = join(dir, "config.json");
    writeFileSync(p, body, "utf8");
    return p;
  };

  // Every case here is about what the FILE contains, so each passes an explicit empty env. Letting
  // these default to `process.env` made them pass or fail based on the developer's shell: since
  // readAuthBlock started applying applyEnvOverlays, a host that exports RELIQUARY_TC_JWT_SECRET
  // (sourcing a deployment .env is enough) injected a jwtSecret into both expectations below and
  // failed two tests that have nothing to do with the environment.
  it("reads the auth block out of a config file", () => {
    const p = write(JSON.stringify({ vaults: [], auth: { mode: "jwt", jwtSecret: "s" } }));
    expect(readAuthBlock(p, {})).toEqual({ mode: "jwt", jwtSecret: "s" });
  });

  it("returns an empty block when auth is absent, rather than throwing", () => {
    // planMint then refuses with "not jwt", which names the actual problem. Throwing here would
    // report a parse failure for a config that parses perfectly well.
    expect(readAuthBlock(write(JSON.stringify({ vaults: [] })), {})).toEqual({});
  });

  it("reports a missing file and invalid JSON distinctly", () => {
    expect(() => readAuthBlock(join(tmpdir(), "tc-mint-nope-658", "config.json"))).toThrow(
      /cannot read config/,
    );
    expect(() => readAuthBlock(write("{not json"))).toThrow(/not valid JSON/);
  });
});

describe("readAuthBlock — RELIQUARY_TC_JWT_SECRET overlay (THE-658 mint-on-env-secret)", () => {
  // The deployment shape the project's own docs recommend — "prefer RELIQUARY_TC_JWT_SECRET, keeps
  // it off disk" — previously could not mint at all, because readAuthBlock read the raw file and
  // skipped applyEnvOverlays, the only thing that injects the env secret into auth.jwtSecret.
  const write = (body: string): string => {
    const dir = tmpDir("tc-mint-env-");
    const p = join(dir, "config.json");
    writeFileSync(p, body, "utf8");
    return p;
  };

  it("mints from an env-supplied secret alone, when the file has none", () => {
    const p = write(JSON.stringify({ vaults: [], auth: { mode: "jwt" } }));
    const auth = readAuthBlock(p, { RELIQUARY_TC_JWT_SECRET: SECRET });
    const { claims } = planMint(auth, cmd(), NOW);
    expect(claims.sub).toBe("cave-agents");
  });

  it("lets the env secret override a file-provided one — same precedence as applyEnvOverlays", () => {
    const p = write(
      JSON.stringify({ vaults: [], auth: { mode: "jwt", jwtSecret: "file-secret" } }),
    );
    const auth = readAuthBlock(p, { RELIQUARY_TC_JWT_SECRET: "env-secret" });
    expect(auth.jwtSecret).toBe("env-secret");
  });

  it("falls back to the file secret when no env var is set", () => {
    const p = write(
      JSON.stringify({ vaults: [], auth: { mode: "jwt", jwtSecret: "file-secret" } }),
    );
    expect(readAuthBlock(p, {}).jwtSecret).toBe("file-secret");
  });

  it("does not let an EMPTY env var blank out a file secret", () => {
    // applyEnvOverlays guards on `if (envSecret)`, so only a TRUTHY value overwrites — "env always
    // wins" is the wrong mental model and would delete a working secret on a host that exports the
    // variable empty. Asserting the guard directly, because the overlay is now shared with the
    // loader and a change to it would silently change what `token mint` reads.
    const p = write(
      JSON.stringify({ vaults: [], auth: { mode: "jwt", jwtSecret: "file-secret" } }),
    );
    expect(readAuthBlock(p, { RELIQUARY_TC_JWT_SECRET: "" }).jwtSecret).toBe("file-secret");
  });

  it("still refuses to mint when there is no secret AND no registry key, naming both ways out", async () => {
    // The refusal moved from planMint to the point where the signing key is chosen, because a
    // registry key can now sign with no configured secret at all.
    const root = tmpDir("tc-mint-nokey-");
    const vault = join(root, "vault");
    mkdirSync(vault);
    const configPath = join(root, "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        vaults: [{ id: "main", path: vault }],
        cacheDir: join(root, "cache"),
        auth: { mode: "jwt" },
      }),
    );
    const saved = process.env.RELIQUARY_TC_JWT_SECRET;
    delete process.env.RELIQUARY_TC_JWT_SECRET;
    try {
      await expect(run_token_mint({ kind: "token-mint", configPath, sub: "a" })).rejects.toThrow(
        /RELIQUARY_TC_JWT_SECRET.*auth rotate-key/,
      );
    } finally {
      if (saved !== undefined) process.env.RELIQUARY_TC_JWT_SECRET = saved;
    }
  });
});

describe("the planned claims are what actually gets signed", () => {
  // The planner agreeing with itself proves nothing if the signer disagrees with it.
  it("produces a token jose verifies under the same secret, audience and max age", async () => {
    const auth = jwtAuth({ audience: "http://reliquary-tc:8765", tokenTtlSeconds: 3600 });
    const { claims } = planMint(auth, cmd({ vault: "main", scopes: "read:notes" }), NOW);
    const { SignJWT } = await import("jose");
    const token = await new SignJWT(claims)
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .sign(new TextEncoder().encode(SECRET));

    const { payload } = await jwtVerify(token, new TextEncoder().encode(SECRET), {
      audience: "http://reliquary-tc:8765",
    });
    expect(payload.sub).toBe("cave-agents");
    expect(payload.vault).toBe("main");
    expect(payload.scopes).toEqual(["read:notes"]);
  });

  it("produces a token the verifier REJECTS under a different audience", async () => {
    // The whole point of binding: a token minted for this resource must not be replayable against
    // another service sharing the secret.
    const { claims } = planMint(jwtAuth({ audience: "http://reliquary-tc:8765" }), cmd(), NOW);
    const { SignJWT } = await import("jose");
    const token = await new SignJWT(claims)
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .sign(new TextEncoder().encode(SECRET));

    await expect(
      jwtVerify(token, new TextEncoder().encode(SECRET), { audience: "http://someone-else" }),
    ).rejects.toThrow();
  });
});

describe("token mint --persona, from the command line to the verifier", () => {
  const rw = ["read:notes", "write:notes"];
  const personas = {
    writer: { vaults: ["team", "other"], scopes: rw, agent: "codex@cave" },
    reader: { vaults: ["team"], scopes: ["read:notes"], agent: "watcher@cave" },
    noAgent: { vaults: ["team"], scopes: rw },
    elsewhere: { vaults: ["other"], scopes: rw, agent: "far@cave" },
    noScope: { vaults: ["team"], scopes: ["read:tasks"], agent: "tasks@cave" },
    shutOut: { vaults: ["closed"], scopes: rw, agent: "out@cave" },
  };
  /** A board of the vault "closed", whose ACL lets nobody read its folder. */
  const CLOSED = "01J0000000000000000000000C";
  const auth = { mode: "jwt", jwtSecret: SECRET, resource: R };
  const deploy = (over: Record<string, unknown> = {}) => {
    const root = tmpDir("tc-mint-persona-");
    const configPath = join(root, "config.json");
    const vault = (id: string) => ({ id, path: join(root, id) });
    const closed = {
      ...vault("closed"),
      acl: { readPaths: ["open", "open/**"], writePaths: ["open", "open/**"] },
    };
    const hosted = [
      { id: BOARD, vault: "team", folder: "coord" },
      { id: CLOSED, vault: "closed", folder: "coord" },
    ];
    writeFileSync(
      configPath,
      JSON.stringify({
        vaults: [vault("team"), vault("other"), closed],
        cacheDir: join(root, "cache"),
        auth,
        personas,
        boards: { hosted },
        transports: { http: { enabled: true } },
        ...over,
      }),
    );
    return { configPath, authDb: join(root, "cache", "auth.db") };
  };

  let out = "";
  let err = "";
  beforeEach(() => {
    vi.stubEnv("RELIQUARY_TC_JWT_SECRET", "");
    vi.spyOn(process.stdout, "write").mockImplementation((c) => {
      out += String(c);
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((c) => {
      err += String(c);
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  /** Run `token mint` as the shell does; what it printed. */
  const mint = async (configPath: string, ...args: string[]) => {
    out = "";
    err = "";
    const parsed = parseCliArgs(["token", "mint", configPath, "--sub", "bot", ...args]);
    if (parsed.kind !== "token-mint") throw new Error(JSON.stringify(parsed));
    await run_token_mint(parsed);
    return { out: out.trim(), err };
  };

  it("mints for /mcp: the claims, and a summary that names the persona", async () => {
    const { configPath } = deploy();
    const minted = await mint(configPath, "--persona", "writer");
    const claims = decodeJwt(minted.out);
    expect(claims).toMatchObject({ aud: R, persona: "writer", scopes: [] });
    expect(claims).not.toHaveProperty("vault");
    expect(minted.err).toContain(
      "vault=(the persona's) persona=writer scopes=(all of the persona's)",
    );

    const json = JSON.parse((await mint(configPath, "--persona", "writer", "--json")).out);
    expect(Object.keys(json)).toEqual(["token", "claims", "ttlSeconds"]);
    expect(json.claims.persona).toBe("writer");
  });

  it("leaves the summary of a token without a persona as it was", async () => {
    const { err: line } = await mint(deploy().configPath);
    expect(line).toMatch(
      /^minted jti=\S+ sub=bot aud=\S+ vault=\(unbound\) scopes=\["\*"\] ttl=\d+s\n$/,
    );
  });

  it.each([
    ["the board's home", "writer", HOME, []],
    ["the board's MCP address", "writer", MCP, []],
    ["a persona that only reads", "reader", HOME, []],
    ["the board's own vault", "writer", HOME, ["--vault", "team"]],
  ])("mints for a board: %s", async (_what, persona, aud, more) => {
    const { out: token } = await mint(
      deploy().configPath,
      "--persona",
      persona,
      "--aud",
      aud,
      ...more,
    );
    expect(decodeJwt(token)).toMatchObject({ aud, persona });
  });

  const board = (id: string) => ["--aud", HOME.replace(BOARD, id)];
  it.each<[string, string[], RegExp]>([
    ["an unknown persona", ["--persona", "nobody"], /"nobody" is not in .*personas.*writer/],
    ["a name every object has", ["--persona", "constructor"], /"constructor" is not in/],
    ["a vault that is not the persona's", ["--persona", "reader", "--vault", "other"], /"team"/],
    ["--scopes", ["--persona", "reader", "--scopes", "*"], /fewer scopes/],
    ["--scopes=", ["--persona", "reader", "--scopes=read:notes"], /fewer scopes/],
    ["a board and no persona", board(BOARD), /needs --persona/],
    ["a board that is not configured", [...board(OTHER), "--persona", "writer"], /not an address/],
    [
      "a board's address spelled another way",
      ["--aud", `${MCP}?x`, "--persona", "writer"],
      /not an address/,
    ],
    ["a persona with no agent", [...board(BOARD), "--persona", "noAgent"], /no role on/],
    ["a persona of another vault", [...board(BOARD), "--persona", "elsewhere"], /no role on/],
    ["a persona whose scopes do not read", [...board(BOARD), "--persona", "noScope"], /no role on/],
    ["a folder ACL that shuts it out", [...board(CLOSED), "--persona", "shutOut"], /no role on/],
    [
      "one of its vaults that is not the board's",
      [...board(BOARD), "--persona", "writer", "--vault", "other"],
      /--vault other.*"team"/,
    ],
  ])("refuses %s, and records nothing", async (_what, args, message) => {
    const { configPath, authDb } = deploy();
    await expect(mint(configPath, ...args)).rejects.toThrow(message);
    expect(existsSync(authDb)).toBe(false);
  });

  it.each([
    `${HOME}/`,
    `${MCP}/`,
    HOME.toLowerCase(),
    HOME.replace("/01J", "/%301J"),
    HOME.replace("https:", "http:"),
    HOME.replace("https://", ""),
    HOME.replace(".test/", ".test:8443/"),
    encodeURIComponent(HOME),
    `${HOME}/a2a`,
    `${HOME}/partyline/wake/codex@cave`,
    `${R}/boards/${BOARD}`,
    `${HOME},${MCP}`,
  ])("refuses a persona token for %s, which is almost a board's address", async (aud) => {
    const { configPath, authDb } = deploy();
    const asked = mint(configPath, "--persona", "writer", "--aud", aud);
    await expect(asked).rejects.toThrow(/not an address.*exactly/);
    expect(existsSync(authDb)).toBe(false);
    // Only a persona token could be meant for a board.
    expect(decodeJwt((await mint(configPath, "--aud", aud)).out).aud).toBe(aud);
  });

  it("mints a persona token for an audience that is no board's, whatever its path", async () => {
    const { configPath } = deploy();
    const elsewhere = "https://elsewhere.test/boards/x";
    const token = await mint(configPath, "--persona", "writer", "--aud", elsewhere);
    expect(decodeJwt(token.out).aud).toBe(elsewhere);

    // The vault endpoint itself may sit under such a path.
    const resource = "https://boards.test/boards/mcp";
    const own = deploy({ auth: { ...auth, resource } });
    expect(decodeJwt((await mint(own.configPath, "--persona", "writer")).out).aud).toBe(resource);
  });

  it.each([
    ["the form of a board's address", MCP],
    ["the form of a board's home", HOME],
  ])("mints a persona token for a vault endpoint whose address has %s", async (_what, resource) => {
    const other = { hosted: [{ id: OTHER, vault: "team", folder: "coord" }] };
    for (const boards of [other, undefined]) {
      const { configPath } = deploy({ auth: { ...auth, resource }, boards });
      for (const more of [[], ["--aud", resource]]) {
        const { out: token } = await mint(configPath, "--persona", "writer", ...more);
        expect(decodeJwt(token).aud).toBe(resource);
        expect(await verifies(configPath, token)).toMatchObject({ mcp: true });
      }
    }
    const listed = deploy({ auth: { ...auth, audience: [R, resource] }, boards: undefined });
    const { out: token } = await mint(listed.configPath, "--persona", "writer");
    expect(decodeJwt(token).aud).toEqual([R, resource]);
  });

  it("checks a board's address that a persona token takes from auth.audience", async () => {
    const one = deploy({ auth: { ...auth, audience: HOME } });
    await expect(mint(one.configPath, "--persona", "noAgent")).rejects.toThrow(/no role on/);
    const { out: token } = await mint(one.configPath, "--persona", "writer");
    expect(decodeJwt(token)).toMatchObject({ aud: HOME, persona: "writer" });

    const { configPath, authDb } = deploy({ auth: { ...auth, audience: [R, HOME] } });
    await expect(mint(configPath, "--persona", "writer")).rejects.toThrow(/auth\.audience.*--aud/);
    expect(existsSync(authDb)).toBe(false);
    for (const aud of [R, HOME]) {
      const { out: chosen } = await mint(configPath, "--persona", "writer", "--aud", aud);
      expect(decodeJwt(chosen).aud).toBe(aud);
    }
    // Without a persona the configured value is taken whole, as before.
    expect(decodeJwt((await mint(configPath)).out).aud).toEqual([R, HOME]);
  });

  it("refuses a persona where the config has none", async () => {
    const { configPath } = deploy({ personas: undefined, boards: undefined });
    await expect(mint(configPath, "--persona", "writer")).rejects.toThrow(/no personas/);
  });

  it("mints for an audience that names no board as before", async () => {
    const { configPath } = deploy();
    for (const aud of ["https://elsewhere.test/boards/x", `${R}/boards`]) {
      const claims = decodeJwt((await mint(configPath, "--aud", aud)).out);
      expect(claims).toMatchObject({ aud, scopes: ["*"] });
    }
  });

  /** Whether the server of `configPath` verifies `token` at its boards and at /mcp. */
  const verifies = async (configPath: string, token: string) => {
    const config = resolveServeConfig(configPath);
    const { registry, close } = await openAuthRegistry(config);
    const good = (verifier: ReturnType<typeof buildJwtVerifier>) =>
      verifier?.verify(token).then(
        () => true,
        () => false,
      );
    try {
      return {
        board: await good(
          buildBoardsVerifier(config.auth, allBoardResources(R, [BOARD]), registry),
        ),
        mcp: await good(
          buildJwtVerifier(
            config.auth,
            registry,
            undefined,
            config.boards?.hosted.map((b) => b.id),
          ),
        ),
      };
    } finally {
      close();
    }
  };

  it("mints a board token that verifies beside a key set, signed with a registry key", async () => {
    const { configPath } = deploy({
      auth: { mode: "jwt", resource: R, jwks: { keys: [] }, algorithms: ["EdDSA"] },
    });
    await run_auth({ kind: "auth", sub: "rotate-key", alg: "EdDSA", configPath });
    const { out: token } = await mint(configPath, "--persona", "writer", "--aud", HOME);
    expect(await verifies(configPath, token)).toEqual({ board: true, mcp: false });
  });

  it("refuses a board token where auth.issuer is set: it names no issuer", async () => {
    const { configPath } = deploy({ auth: { ...auth, issuer: "https://idp.test" } });
    const asked = mint(configPath, "--persona", "writer", "--aud", HOME);
    await expect(asked).rejects.toThrow(/auth\.issuer/);
    // What the refusal rests on: a token without `iss` does not verify there.
    const { out: token } = await mint(configPath, "--persona", "writer");
    expect(await verifies(configPath, token)).toEqual({ board: false, mcp: false });
  });

  it("gives a persona token no longer life than the server allows it, also when no cap is set", async () => {
    const { configPath, authDb } = deploy();
    const cap = resolveServeConfig(configPath).auth.tokenTtlSeconds;
    const asked = mint(configPath, "--persona", "writer", "--ttl", String(cap + 1));
    await expect(asked).rejects.toThrow(`exceeds auth.tokenTtlSeconds (${cap}s)`);
    expect(existsSync(authDb)).toBe(false);
    const { iat, exp } = decodeJwt((await mint(configPath, "--persona", "writer")).out);
    expect(Number(exp) - Number(iat)).toBe(cap);
  });

  it("refuses a board token where the server has no HTTP transport", async () => {
    const { configPath, authDb } = deploy({ transports: { http: { enabled: false } } });
    const asked = mint(configPath, "--persona", "writer", "--aud", HOME);
    await expect(asked).rejects.toThrow(/transports\.http\.enabled/);
    expect(existsSync(authDb)).toBe(false);
  });

  it("refuses a persona token signed with an algorithm that auth.algorithms leaves out", async () => {
    const { configPath } = deploy({ auth: { ...auth, algorithms: ["EdDSA"] } });
    const args = ["--persona", "writer", "--aud", HOME];
    await expect(mint(configPath, ...args)).rejects.toThrow(/HS256.*auth\.algorithms.*EdDSA/);
    const { registry, close } = await openAuthRegistry(resolveServeConfig(configPath));
    const recorded = registry.listTokens().length;
    close();
    expect(recorded).toBe(0);

    await run_auth({ kind: "auth", sub: "rotate-key", alg: "EdDSA", configPath });
    const { out: token } = await mint(configPath, ...args);
    expect(await verifies(configPath, token)).toEqual({ board: true, mcp: false });
  });
});
