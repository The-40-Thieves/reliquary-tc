// `reliquary-tc auth as vaults show|set|clear`: argv parsing, and the command against a real
// config file and oauth.db. The bound is only ever written by the command.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openOauthDb } from "../src/auth/oauth-db";
import { parseCliArgs } from "../src/cli/args";
import { run_auth } from "../src/cli/commands/auth";
import { resolveServeConfig } from "../src/cli/resolve-config";
import { makeTempDir, rmTemp } from "./tmp";

const RESOURCE = "https://vaults-cli.example/mcp";
let dir = "";
let configPath = "";
let printed = "";

function writeConfig(as: boolean): void {
  const vaults = ["alpha", "beta"].map((id) => {
    mkdirSync(join(dir, id), { recursive: true });
    return { id, path: join(dir, id) };
  });
  const issuer = { enabled: true, issuer: "https://vaults-cli.example" };
  const auth = {
    mode: "jwt",
    resource: RESOURCE,
    ...(as ? { as: issuer } : { jwtSecret: randomBytes(32).toString("hex") }),
  };
  mkdirSync(join(dir, "cache"), { recursive: true });
  writeFileSync(configPath, JSON.stringify({ vaults, cacheDir: join(dir, "cache"), auth }));
}

/** Run SQL against the deployment's oauth.db and return the rows of a query. */
async function sql<T>(text: string, ...params: unknown[]): Promise<T[]> {
  const opened = await openOauthDb(resolveServeConfig(configPath));
  try {
    const statement = opened.db.prepare(text);
    if (text.startsWith("SELECT")) return statement.all(...params) as T[];
    statement.run(...params);
    return [];
  } finally {
    opened.close();
  }
}

const seedGrant = (id: string, vault: string | null) =>
  sql(
    "INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, vault, created_at) VALUES (?, 'sub-1', 'app', 'https://app.example/cb', 'read:notes', ?, ?, 1)",
    id,
    RESOURCE,
    vault,
  );
const bound = async () =>
  (await sql<{ vaults_allowed: string | null }>("SELECT vaults_allowed FROM users"))[0]
    ?.vaults_allowed;

async function vaultsCommand(...args: string[]): Promise<string> {
  printed = "";
  const parsed = parseCliArgs(["auth", "as", "vaults", ...args, "--config", configPath]);
  if (parsed.kind !== "auth") throw new Error(`not parsed: ${JSON.stringify(parsed)}`);
  await run_auth(parsed);
  return printed;
}
const json = async (...args: string[]) => JSON.parse(await vaultsCommand(...args, "--json"));

beforeEach(async () => {
  dir = makeTempDir("as-vaults-cli-");
  configPath = join(dir, "config.json");
  writeConfig(true);
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    printed += String(chunk);
    return true;
  });
  await sql(
    "INSERT INTO users (sub, username, password_hash, created_at) VALUES ('sub-1', 'operator', 'test-placeholder', 1)",
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  rmTemp(dir);
});

describe("argv", () => {
  const parse = (...args: string[]) => parseCliArgs(["auth", "as", "vaults", ...args]);

  it("parses show, set and clear", () => {
    expect(parse("show", "--user", "operator", "--config", "c.json", "--json")).toEqual({
      kind: "auth",
      sub: "as-vaults-show",
      configPath: "c.json",
      json: true,
      user: "operator",
    });
    expect(parse("set", "--user=operator", "--vaults", "alpha, beta,,alpha", "--yes")).toEqual({
      kind: "auth",
      sub: "as-vaults-set",
      json: false,
      user: "operator",
      vaults: ["alpha", "beta", "alpha"],
      yes: true,
    });
    expect(parse("clear", "--user", "operator")).toEqual({
      kind: "auth",
      sub: "as-vaults-clear",
      json: false,
      user: "operator",
      yes: false,
    });
  });

  it("refuses anything ambiguous or incomplete", () => {
    for (const args of [
      [],
      ["show"],
      ["set", "--user", "operator"],
      ["set", "--vaults", "alpha"],
      ["set", "--user", "operator", "--vaults=,"],
      ["set", "--user", "operator", "--vaults", "alpha", "--vaults", "beta"],
      ["set", "--user", "operator", "--vaults", "alpha", "extra"],
      ["clear", "--user", "operator", "--vaults", "alpha"],
      ["show", "--user", "operator", "--yes"],
      ["show", "--user", "operator", "--all"],
      ["drop", "--user", "operator"],
    ]) {
      expect(parse(...args), args.join(" ")).toMatchObject({ kind: "error" });
    }
  });
});

describe("the command", () => {
  it("shows unbounded, sets a list, shows it, and clears it", async () => {
    expect(await json("show", "--user", "operator")).toEqual({
      user: "operator",
      sub: "sub-1",
      vaults: null,
    });
    expect(await vaultsCommand("show", "--user", "operator")).toContain("unbounded");

    const set = await json("set", "--user", "Operator", "--vaults", "beta,alpha");
    expect(set).toMatchObject({
      user: "operator",
      before: null,
      after: ["beta", "alpha"],
      applied: true,
      grants: [],
    });
    expect(await bound()).toBe("beta,alpha");
    expect(await vaultsCommand("show", "--user", "operator")).toContain("beta, alpha");

    const cleared = await json("clear", "--user", "operator");
    expect(cleared).toMatchObject({ before: ["beta", "alpha"], after: null, applied: true });
    expect(await bound()).toBeNull();
  });

  it("refuses an unknown vault, an unknown user and a disabled one, changing nothing", async () => {
    await expect(
      vaultsCommand("set", "--user", "operator", "--vaults", "alpha,gamma"),
    ).rejects.toThrow(/not a vault in this config: gamma/);
    await expect(vaultsCommand("set", "--user", "nobody", "--vaults", "alpha")).rejects.toThrow(
      /no enabled account/,
    );
    await expect(vaultsCommand("show", "--user", "nobody")).rejects.toThrow(/no enabled account/);
    await sql("UPDATE users SET disabled_at = 1");
    await expect(vaultsCommand("clear", "--user", "operator")).rejects.toThrow(
      /no enabled account/,
    );
    expect(await bound()).toBeNull();
  });

  it("prints the effect and changes nothing without --yes when a live grant's issuance would change", async () => {
    await seedGrant("keeps", "alpha");
    await seedGrant("loses", "beta");
    await seedGrant("floats", null);
    const set = ["set", "--user", "operator", "--vaults", "alpha"];

    await expect(vaultsCommand(...set)).rejects.toThrow(/--yes/);
    expect(printed).toContain("grant keeps");
    expect(printed).toContain("unchanged");
    expect(printed).toMatch(/grant loses[^\n]*stops issuing/);
    expect(printed).toMatch(/grant floats[^\n]*alpha/);
    expect(printed).toContain("invalid_grant");
    expect(printed).toContain("NOT applied");
    expect(await bound()).toBeNull();

    await expect(vaultsCommand(...set, "--json")).rejects.toThrow(/--yes/);
    const held = JSON.parse(printed);
    expect(held).toMatchObject({ applied: false, needsYes: true, before: null, after: ["alpha"] });
    expect(
      Object.fromEntries(held.grants.map((g: { id: string; effect: string }) => [g.id, g.effect])),
    ).toEqual({ keeps: "unchanged", loses: "stops", floats: "rebound" });
    expect(await bound()).toBeNull();

    const done = await json(...set, "--yes");
    expect(done).toMatchObject({ applied: true, needsYes: false });
    expect(await bound()).toBe("alpha");
    expect(await sql("SELECT id, vault, revoked_at FROM grants ORDER BY id")).toEqual([
      { id: "floats", vault: null, revoked_at: null },
      { id: "keeps", vault: "alpha", revoked_at: null },
      { id: "loses", vault: "beta", revoked_at: null },
    ]);
  });

  it("asks for --yes on a clear that lets a grant issue again", async () => {
    await seedGrant("loses", "beta");
    await json("set", "--user", "operator", "--vaults", "alpha", "--yes");
    await expect(vaultsCommand("clear", "--user", "operator")).rejects.toThrow(/--yes/);
    expect(printed).toMatch(/grant loses[^\n]*resumes issuing/);
    expect(printed).toContain("NOT applied");
    expect(await bound()).toBe("alpha");
    const cleared = await json("clear", "--user", "operator", "--yes");
    expect(cleared).toMatchObject({ applied: true, needsYes: false });
    expect(cleared.grants).toMatchObject([{ id: "loses", effect: "resumes" }]);
    expect(await bound()).toBeNull();
  });

  it("refuses when the authorization server is not enabled", async () => {
    writeConfig(false);
    await expect(vaultsCommand("show", "--user", "operator")).rejects.toThrow(
      /auth\.as is not enabled/,
    );
  });
});
