// `reliquary-tc auth as scopes show|set|clear`: argv parsing, and the command against a real
// config file and oauth.db. The bound is only ever written by the command.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openOauthDb } from "../src/auth/oauth-db";
import { parseCliArgs } from "../src/cli/args";
import { run_auth } from "../src/cli/commands/auth";
import { resolveServeConfig } from "../src/cli/resolve-config";
import { openConfiguredDatabase } from "../src/db/open";
import type { Database } from "../src/db/types";
import { makeTempDir, rmTemp } from "./tmp";

const ORIGIN = "https://scopes-cli.example";
const USER = ["--user", "operator"];
let dir = "";
let configPath = "";
let printed = "";

function writeConfig(as: Record<string, unknown>): void {
  const auth = { mode: "jwt", resource: `${ORIGIN}/mcp`, jwtSecret: "test-only-".repeat(5), ...as };
  const vaults = [{ id: "alpha", path: dir }];
  writeFileSync(configPath, JSON.stringify({ vaults, cacheDir: join(dir, "cache"), auth }));
}

async function withDb<T>(use: (db: Database) => T): Promise<T> {
  const opened = await openOauthDb(resolveServeConfig(configPath));
  try {
    return use(opened.db);
  } finally {
    opened.close();
  }
}
const run = (sql: string) => withDb((db) => db.prepare(sql).run());
const bound = () =>
  withDb(
    (db) =>
      (
        db.prepare("SELECT scopes_allowed AS s FROM users").get() as
          | { s: string | null }
          | undefined
      )?.s,
  );
/** The audit events in cache.db, oldest first. */
async function events(): Promise<string[]> {
  const cache = await openConfiguredDatabase(resolveServeConfig(configPath), "cache.db");
  try {
    const found = cache.prepare("SELECT event_type AS type FROM event_log").all();
    return (found as { type: string }[]).map((e) => e.type);
  } finally {
    cache.close?.();
  }
}
const seedGrant = (id: string, scope: string) =>
  run(
    `INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, created_at) VALUES ('${id}', 'sub-1', 'app', 'https://app.example/cb', '${scope}', '${ORIGIN}/mcp', 1)`,
  );

async function scopes(...args: string[]): Promise<string> {
  printed = "";
  const parsed = parseCliArgs(["auth", "as", "scopes", ...args, "--config", configPath]);
  if (parsed.kind !== "auth") throw new Error(`not parsed: ${JSON.stringify(parsed)}`);
  await run_auth(parsed);
  return printed;
}
const json = async (...args: string[]) => JSON.parse(await scopes(...args, "--json"));

beforeEach(async () => {
  dir = makeTempDir("as-scopes-cli-");
  configPath = join(dir, "config.json");
  mkdirSync(join(dir, "cache"));
  writeConfig({ as: { enabled: true, issuer: ORIGIN }, jwtSecret: undefined });
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    printed += String(chunk);
    return true;
  });
  await run(
    "INSERT INTO users (sub, username, password_hash, created_at) VALUES ('sub-1', 'operator', 'test-placeholder', 1)",
  );
});
afterEach(() => {
  vi.restoreAllMocks();
  rmTemp(dir);
});

describe("argv", () => {
  const parse = (...args: string[]) => parseCliArgs(["auth", "as", "scopes", ...args]);

  it("parses show, set and clear", () => {
    const base = { kind: "auth", json: false, user: "operator" };
    expect(parse("show", ...USER, "--config", "c.json", "--json")).toEqual({
      ...base,
      sub: "as-scopes-show",
      configPath: "c.json",
      json: true,
    });
    expect(parse("set", "--user=operator", "--scopes", "*, admin:board,,*", "--yes")).toEqual({
      ...base,
      sub: "as-scopes-set",
      scopes: ["*", "admin:board", "*"],
      yes: true,
    });
    expect(parse("clear", ...USER)).toEqual({ ...base, sub: "as-scopes-clear", yes: false });
  });

  it("refuses anything ambiguous or incomplete", () => {
    for (const args of [
      [],
      ["show"],
      ["set", ...USER],
      ["set", "--scopes", "read:notes"],
      ["set", ...USER, "--scopes=,"],
      ["set", ...USER, "--scopes", "read:notes", "--scopes", "write:notes"],
      ["set", ...USER, "--scopes", "read:notes", "write:notes"],
      ["set", ...USER, "--vaults", "alpha"],
      ["clear", ...USER, "--scopes", "read:notes"],
      ["show", ...USER, "--yes"],
      ["drop", ...USER],
    ]) {
      expect(parse(...args), args.join(" ")).toMatchObject({
        kind: "error",
        message: expect.stringContaining("auth as scopes requires"),
      });
    }
  });
});

describe("the command", () => {
  it("shows unbounded, sets a list, shows it, clears it, and records each change", async () => {
    expect(await json("show", ...USER)).toEqual({
      user: "operator",
      sub: "sub-1",
      scopes: null,
      namesAdminBoard: false,
    });
    expect(await scopes("show", ...USER)).toContain("unbounded");

    // The account name is normalised as it was when the account was made.
    expect(await json("set", "--user", " Operator", "--scopes", "*,admin:board")).toEqual({
      user: "operator",
      sub: "sub-1",
      before: null,
      after: ["*", "admin:board"],
      applied: true,
      needsYes: false,
      namesAdminBoard: { before: false, after: true },
      grants: [],
    });
    expect(await bound()).toBe("*,admin:board");
    expect(await scopes("show", ...USER)).toContain("*, admin:board");
    // Setting the same list again, or clearing twice, changes nothing and leaves no record.
    await scopes("set", ...USER, "--scopes", "*,admin:board");
    expect(await json("clear", ...USER)).toMatchObject({ after: null, applied: true });
    expect(await bound()).toBeNull();
    await scopes("clear", ...USER);

    expect(await events()).toEqual(Array(2).fill("auth_account_scopes_changed"));
  });

  it("records the change even when its report cannot be printed", async () => {
    vi.mocked(process.stdout.write).mockImplementation(() => {
      throw new Error("EPIPE");
    });
    await expect(scopes("set", ...USER, "--scopes", "*")).rejects.toThrow("EPIPE");
    expect(await bound()).toBe("*");
    expect(await events()).toEqual(["auth_account_scopes_changed"]);
  });

  it("refuses a malformed scope and an account that is unknown or disabled, changing nothing", async () => {
    await expect(scopes("set", ...USER, "--scopes", "read:notes,board")).rejects.toThrow(
      /cannot be an allowed scope: "board"/,
    );
    const nobody = ["--user", "nobody"];
    await expect(scopes("set", ...nobody, "--scopes", "*")).rejects.toThrow(/no enabled account/);
    await expect(scopes("show", ...nobody)).rejects.toThrow(/no enabled account/);
    await run("UPDATE users SET disabled_at = 1");
    await expect(scopes("clear", ...USER)).rejects.toThrow(/no enabled account/);
    expect(await bound()).toBeNull();
  });

  it("prints the effect and changes nothing without --yes when a live grant would lose a scope or stop", async () => {
    await seedGrant("keeps", "read:notes");
    await seedGrant("loses", "read:notes write:notes");
    await seedGrant("ends", "write:notes");
    const set = ["set", ...USER, "--scopes", "read:*,admin:board"];

    await expect(scopes(...set)).rejects.toThrow(/--yes/);
    expect(printed).toMatch(/grant keeps [^\n]*unchanged/);
    expect(printed).toMatch(/grant loses [^\n]*loses write:notes/);
    expect(printed).toMatch(/grant ends [^\n]*stops issuing/);
    expect(printed).toContain("NOT applied");
    expect(printed).toMatch(
      /Access tokens already issued are not revoked and work until they expire/,
    );
    expect(printed).toMatch(/needs admin:board named in the list/);
    await expect(scopes(...set, "--json")).rejects.toThrow(/--yes/);
    expect(JSON.parse(printed)).toMatchObject({ applied: false, needsYes: true });
    expect(await bound()).toBeNull();

    expect(await json(...set, "--yes")).toMatchObject({
      applied: true,
      needsYes: false,
      grants: [
        { id: "keeps", effect: "unchanged" },
        { id: "loses", effect: "narrows", lost: ["write:notes"] },
        { id: "ends", effect: "stops" },
      ],
    });
    expect(await bound()).toBe("read:*,admin:board");

    await expect(scopes("clear", ...USER)).rejects.toThrow(/--yes/);
    expect(printed).toMatch(/grant loses [^\n]*regains write:notes/);
    expect(printed).toMatch(/grant ends [^\n]*resumes issuing/);
    expect(await bound()).toBe("read:*,admin:board");
    await scopes("clear", ...USER, "--yes");
    expect(await bound()).toBeNull();
  });

  it("says whether the list names admin:board, before and after", async () => {
    const line = "names admin:board, which deciding held board writes in the browser needs: ";
    const set = (list: string) => scopes("set", ...USER, "--scopes", list);
    expect(await scopes("show", ...USER)).toContain(`${line}no\n`);
    expect(await set("*,admin:board")).toContain(`${line}no -> yes\n`);
    expect(await scopes("show", ...USER)).toContain(`${line}yes\n`);
    // The pages are served only while the server hosts a board, which the command cannot see.
    expect(printed).toMatch(/only while the server serves them/);
    expect(await json("show", ...USER)).toMatchObject({ namesAdminBoard: true });
    // A scope that only resembles it and a list without it both leave the account unable to decide.
    expect(await set("*,admin:boards")).toContain(`${line}yes -> no\n`);
    expect(await set("*")).toContain(`${line}no -> no\n`);
    await set("*,admin:board");
    expect(await json("clear", ...USER)).toMatchObject({
      namesAdminBoard: { before: true, after: false },
    });
  });

  it("says why a grant issues nothing, and what a part of a wildcard still issues", async () => {
    await seedGrant("wide", "read:*");
    await seedGrant("gone", "write:notes");
    await expect(scopes("set", ...USER, "--scopes", "read:notes")).rejects.toThrow(/--yes/);
    expect(printed).toMatch(/grant wide [^\n]*loses read:\*: [^\n]*read:notes only where/);
    expect(printed).not.toMatch(/grant wide [^\n]*stops issuing/);
    expect(printed).toMatch(/grant gone [^\n]*stops issuing: the allowed scopes leave it none/);

    // A scope written on the grant is issued unasked; only the rest of the wildcard must be named.
    await seedGrant("both", "* read:notes");
    await expect(scopes("set", ...USER, "--scopes", "read:*")).rejects.toThrow(/--yes/);
    expect(printed).toMatch(/grant both [^\n]* carry read:notes, and read:\* only where/);

    await scopes("set", ...USER, "--scopes", "admin:board", "--yes");
    await scopes("set", ...USER, "--scopes", "admin:vault", "--yes");
    expect(printed).toMatch(
      /grant gone [^\n]*does not issue now and still will not: the allowed scopes leave it none/,
    );
    await run("UPDATE users SET scopes_allowed = NULL, vaults_allowed = 'v1,v2'");
    await scopes("set", ...USER, "--scopes", "*");
    expect(printed).toMatch(
      /grant gone [^\n]*still will not: the account's allowed vaults do not permit it/,
    );
  });

  it("shows control characters of a stored grant as escapes", async () => {
    await seedGrant("odd", "read:a\u001b[2Kb");
    await scopes("set", ...USER, "--scopes", "*");
    expect(printed).toContain("read:a\\u{1b}[2Kb");
    expect(printed).not.toContain("\u001b");
  });

  it("refuses when the authorization server is not enabled", async () => {
    writeConfig({});
    await expect(scopes("show", ...USER)).rejects.toThrow(/auth\.as is not enabled/);
  });
});
