import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addReviewerDesignation } from "../src/auth/as-reviewer-designations";
import { oauthDbPath, openOauthDb } from "../src/auth/oauth-db";
import { appendReviewAudit } from "../src/auth/review-audit";
import { parseCliArgs } from "../src/cli/args";
import { run_auth } from "../src/cli/commands/auth";
import { openConfiguredDatabase } from "../src/db/open";
import { makeTempDir, rmTemp } from "./tmp";

type OauthDb = Awaited<ReturnType<typeof openOauthDb>>["db"];
type Site = { dir: string; configPath: string; cfg: ReturnType<typeof ServerConfigSchema.parse> };
type Options = { as?: boolean; root?: boolean; vault?: boolean };

const NOTE_TEXT = "private agenda body that no operator command may print";
const MARKER = "RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT";
const DAY = 86_400_000;

function writeSite(dir: string, options: Options = {}): Site {
  const vault = join(dir, "vault");
  mkdirSync(vault, { recursive: true });
  writeFileSync(join(vault, "agenda.md"), NOTE_TEXT);
  writeFileSync(join(vault, "draft.md"), NOTE_TEXT);
  const client = (clientId: string) => ({
    clientId,
    name: clientId,
    redirectUris: [`https://${clientId}.example/cb`],
  });
  const raw = {
    vaults: [{ id: "work", path: vault, managedReview: { enabled: options.vault === true } }],
    cacheDir: join(dir, "cache"),
    managedReview: { enabled: options.root === true },
    acl: { readPaths: ["agenda.md"] },
    auth: {
      mode: "jwt",
      resource: "https://vault.example/mcp",
      as: {
        enabled: options.as !== false,
        issuer: "https://vault.example",
        clients: [client("writer"), client("reader")],
      },
    },
  };
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify(raw));
  return { dir, configPath, cfg: ServerConfigSchema.parse(raw) };
}

function seedAccounts(db: OauthDb): void {
  const user = db.prepare(
    "INSERT INTO users (sub, username, password_hash, scopes_allowed, vaults_allowed, created_at) VALUES (?, ?, 'test-placeholder', ?, 'work', 1)",
  );
  user.run("w", "writer", "read:notes,write:notes");
  user.run("r", "reviewer", "read:notes");
  user.run("r2", "second", "read:notes");
  const grant = db.prepare(
    "INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, vault, created_at) VALUES (?, ?, ?, ?, ?, 'https://vault.example/mcp', 'work', 1)",
  );
  grant.run("gw", "w", "writer", "https://writer.example/cb", "read:notes write:notes");
  grant.run("gr", "r", "reader", "https://reader.example/cb", "read:notes");
  grant.run("gr2", "r2", "reader", "https://reader.example/cb", "read:notes");
}

/** Seeds the accounts and one designation; returns the designation id. */
async function seedDesignation(site: Site): Promise<string> {
  mkdirSync(site.cfg.cacheDir, { recursive: true });
  const store = await openOauthDb(site.cfg);
  try {
    seedAccounts(store.db);
    const made = addReviewerDesignation(store.db, {
      username: "reviewer",
      grantId: "gw",
      readGrantId: "gr",
      vaults: ["work"],
      now: 5,
    });
    if (!made) throw new Error("fixture designation refused");
    return made.id;
  } finally {
    store.close();
  }
}

async function withDb(site: Site, change: (db: OauthDb) => void): Promise<void> {
  const store = await openOauthDb(site.cfg);
  try {
    change(store.db);
  } finally {
    store.close();
  }
}

let dir: string;
let output: string;

beforeEach(() => {
  dir = makeTempDir("review-operator-");
  output = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmTemp(dir);
});

async function run(site: Site, ...args: string[]): Promise<string> {
  output = "";
  const parsed = parseCliArgs(["auth", "as", ...args, "--config", site.configPath]);
  if (parsed.kind !== "auth") throw new Error(`not an auth command: ${JSON.stringify(parsed)}`);
  await run_auth(parsed);
  return output;
}

const runJson = async (site: Site, ...args: string[]) =>
  JSON.parse(await run(site, ...args, "--json"));

describe("operator command parsing", () => {
  it("parses the three operator commands", () => {
    expect(
      parseCliArgs(["auth", "as", "review", "audit", "--since", "7d", "--limit", "5", "--json"]),
    ).toMatchObject({ kind: "auth", sub: "as-review-audit", since: "7d", limit: 5, json: true });
    expect(parseCliArgs(["auth", "as", "review", "status"])).toMatchObject({
      kind: "auth",
      sub: "as-review-status",
    });
    expect(
      parseCliArgs(["auth", "as", "reviewers", "check", "d1", "--path", "a.md"]),
    ).toMatchObject({
      kind: "auth",
      sub: "as-reviewers-check",
      designationId: "d1",
      notePath: "a.md",
    });
  });

  it.each([
    ["review"],
    ["review", "approve", "x"],
    ["review", "decline", "x"],
    ["review", "audit", "extra"],
    ["review", "audit", "--limit", "0"],
    ["review", "audit", "--limit", "many"],
    ["review", "status", "--since", "1d"],
    ["reviewers", "check"],
    ["reviewers", "check", "one", "two"],
  ])("refuses %j", (...args) => {
    expect(parseCliArgs(["auth", "as", ...args])).toMatchObject({ kind: "error" });
  });
});

/** Four histories: completed, declined, uncertain and one still open. */
function seedHistories(db: OauthDb, designationId: string, base: number): void {
  const add = (auditId: string, events: string[], start: number) =>
    events.forEach((event, index) => {
      appendReviewAudit(db, {
        auditId,
        designationId,
        event: event as "requested",
        at: start + index,
      });
    });
  add("a-done", ["requested", "approved", "execution_started", "execution_completed"], base);
  add("a-declined", ["requested", "declined"], base + 10);
  add(
    "a-uncertain",
    ["requested", "approved", "execution_started", "execution_uncertain"],
    base + 20,
  );
  add("a-open", ["requested"], base + 30);
}

describe("auth as review audit", () => {
  it("lists each history with its events and flags the unfinished and uncertain ones", async () => {
    const site = writeSite(dir);
    const designationId = await seedDesignation(site);
    const base = Date.now() - 1000;
    await withDb(site, (db) => seedHistories(db, designationId, base));
    const report = await runJson(site, "review", "audit");
    expect(report.total).toBe(4);
    const byId = new Map(
      (report.histories as Array<{ auditId: string }>).map((history) => [history.auditId, history]),
    );
    expect(byId.get("a-done")).toMatchObject({
      designationId,
      latestEvent: "execution_completed",
      attention: null,
      events: [
        { event: "requested", at: base },
        { event: "approved", at: base + 1 },
        { event: "execution_started", at: base + 2 },
        { event: "execution_completed", at: base + 3 },
      ],
    });
    expect(byId.get("a-declined")).toMatchObject({ latestEvent: "declined", attention: null });
    expect(byId.get("a-uncertain")).toMatchObject({ attention: "uncertain" });
    expect(byId.get("a-open")).toMatchObject({ latestEvent: "requested", attention: "unfinished" });
  });

  it("prints identifiers, events and times only", async () => {
    const site = writeSite(dir);
    const designationId = await seedDesignation(site);
    await withDb(site, (db) => seedHistories(db, designationId, Date.now() - 1000));
    const text = await run(site, "review", "audit");
    expect(text).toContain("a-uncertain");
    expect(text).toContain("execution_uncertain");
    expect(text).toMatch(/a-uncertain\t.*\tuncertain/);
    expect(text).toMatch(/a-open\t.*\tunfinished/);
    expect(text).not.toContain(NOTE_TEXT);
    expect(text).not.toContain("agenda.md");
    expect(text).not.toContain("test-placeholder");
  });

  it("filters by --since and bounds the list with --limit", async () => {
    const site = writeSite(dir);
    const designationId = await seedDesignation(site);
    const now = Date.now();
    await withDb(site, (db) => {
      appendReviewAudit(db, {
        auditId: "old",
        designationId,
        event: "requested",
        at: now - 9 * DAY,
      });
      appendReviewAudit(db, {
        auditId: "old",
        designationId,
        event: "declined",
        at: now - 8 * DAY,
      });
      seedHistories(db, designationId, now - 1000);
    });
    expect((await runJson(site, "review", "audit")).total).toBe(5);
    const recent = await runJson(site, "review", "audit", "--since", "7d");
    expect(recent.total).toBe(4);
    expect(JSON.stringify(recent)).not.toContain('"old"');
    const iso = new Date(now - 10 * DAY).toISOString();
    expect((await runJson(site, "review", "audit", "--since", iso)).total).toBe(5);
    const bounded = await runJson(site, "review", "audit", "--limit", "2");
    expect(bounded).toMatchObject({ total: 5, shown: 2 });
    expect(bounded.histories.map((h: { auditId: string }) => h.auditId)).toEqual([
      "a-uncertain",
      "a-open",
    ]);
    await expect(run(site, "review", "audit", "--since", "soon")).rejects.toThrow("--since");
  });

  it("exits non-zero when the authorization server is off", async () => {
    const site = writeSite(dir, { as: false });
    await expect(run(site, "review", "audit")).rejects.toThrow("auth.as is not enabled");
  });

  it("reads nothing and creates no store when there is none", async () => {
    const site = writeSite(dir);
    expect(await runJson(site, "review", "audit")).toEqual({ total: 0, shown: 0, histories: [] });
    expect(existsSync(oauthDbPath(site.cfg.cacheDir))).toBe(false);
  });
});

type Condition = { name: string; result: "pass" | "fail" | "skipped" };

/** Runs the check, which rejects when a condition is not met, and returns its report. */
async function check(site: Site, id: string, ...args: string[]) {
  let failed = false;
  try {
    await run(site, "reviewers", "check", id, ...args, "--json");
  } catch (error) {
    if (!String(error).includes("reviewer designation check")) throw error;
    failed = true;
  }
  const report = JSON.parse(output) as { ok: boolean; conditions: Condition[] };
  expect(report.ok).toBe(!failed);
  const result = (name: string) => report.conditions.find((c) => c.name === name)?.result;
  return { report, result };
}

const BREAKS: Array<[string, (db: OauthDb) => void]> = [
  [
    "designation_active",
    (db) => db.prepare("UPDATE reviewer_designations SET revoked_at = 9").run(),
  ],
  [
    "requesting_grant_live",
    (db) => db.prepare("UPDATE grants SET revoked_at = 9 WHERE id = 'gw'").run(),
  ],
  [
    "requesting_grant_scopes",
    (db) => db.prepare("UPDATE grants SET scope = 'write:notes' WHERE id = 'gw'").run(),
  ],
  [
    "requesting_grant_resource",
    (db) =>
      db.prepare("UPDATE grants SET resource = 'https://other.example/mcp' WHERE id = 'gw'").run(),
  ],
  ["read_grant_live", (db) => db.prepare("UPDATE grants SET revoked_at = 9 WHERE id = 'gr'").run()],
  [
    "read_grant_read_only",
    (db) => db.prepare("UPDATE grants SET scope = 'read:notes read:tags' WHERE id = 'gr'").run(),
  ],
  [
    "read_grant_no_persona",
    (db) => db.prepare("UPDATE grants SET persona = 'p' WHERE id = 'gr'").run(),
  ],
  [
    "requesting_client_current",
    (db) =>
      db
        .prepare("UPDATE grants SET redirect_uri = 'https://gone.example/cb' WHERE id = 'gw'")
        .run(),
  ],
  [
    "read_client_current",
    (db) =>
      db
        .prepare("UPDATE grants SET redirect_uri = 'https://gone.example/cb' WHERE id = 'gr'")
        .run(),
  ],
  [
    "operator_account",
    (db) => db.prepare("UPDATE users SET disabled_at = 9 WHERE sub = 'r'").run(),
  ],
  [
    "caller_account",
    (db) => db.prepare("UPDATE users SET scopes_allowed = 'read:notes' WHERE sub = 'w'").run(),
  ],
  [
    "single_designation",
    (db) =>
      db
        .prepare(
          "INSERT INTO reviewer_designations (id, operator_sub, grant_id, read_grant_id, caller_sub, client_id, vault, operation, created_at) VALUES ('second', 'r2', 'gw', 'gr2', 'w', 'writer', 'work', 'write_note', 6)",
        )
        .run(),
  ],
];

describe("auth as reviewers check", () => {
  it("passes every condition for a designation that can take effect", async () => {
    const site = writeSite(dir);
    const id = await seedDesignation(site);
    const { report, result } = await check(site, id, "--path", "agenda.md");
    expect(report.conditions.map((c) => c.result)).toEqual(report.conditions.map(() => "pass"));
    expect(report.conditions.length).toBeGreaterThanOrEqual(15);
    expect(result("path_readable")).toBe("pass");
    expect(result("live_policy_match")).toBe("pass");
    const text = await run(site, "reviewers", "check", id);
    expect(text).toContain("pass\tsingle_designation");
    expect(text).not.toContain("path_readable");
    expect(text).not.toContain(NOTE_TEXT);
  });

  it.each(BREAKS)("reports a failing %s", async (name, change) => {
    const site = writeSite(dir);
    const id = await seedDesignation(site);
    await withDb(site, change);
    const { report, result } = await check(site, id, "--path", "agenda.md");
    expect(report.ok).toBe(false);
    expect(result(name)).toBe("fail");
    expect(result("live_policy_match")).not.toBe("pass");
  });

  it("reports an unknown designation and a path the reader may not read", async () => {
    const site = writeSite(dir);
    const id = await seedDesignation(site);
    const unknown = await check(site, "no-such-designation");
    expect(unknown.result("designation_recorded")).toBe("fail");
    expect(unknown.result("read_grant_live")).toBe("skipped");
    const blocked = await check(site, id, "--path", "draft.md");
    expect(blocked.result("single_designation")).toBe("pass");
    expect(blocked.result("path_readable")).toBe("fail");
    expect(blocked.result("live_policy_match")).toBe("fail");
  });
});

const SWITCHES = [true, false].flatMap((marker) =>
  [true, false].flatMap((root) => [true, false].map((vault) => ({ marker, root, vault }))),
);

describe("auth as review status", () => {
  it.each(SWITCHES)("reports marker=$marker root=$root vault=$vault", async (state) => {
    const site = writeSite(dir, state);
    vi.stubEnv(MARKER, state.marker ? "1" : "");
    const on = state.marker && state.root && state.vault;
    expect(await runJson(site, "review", "status")).toMatchObject({
      deploymentMarker: state.marker,
      rootKey: state.root,
      vaults: [{ id: "work", vaultKey: state.vault, managedReview: on, activeDesignations: null }],
    });
    expect(await run(site, "review", "status")).toContain(
      `work\t${state.vault}\t${on ? "on" : "off"}`,
    );
    expect(existsSync(oauthDbPath(site.cfg.cacheDir))).toBe(false);
  });

  it("names the issuer, the review page and the designations per vault", async () => {
    const site = writeSite(dir, { root: true, vault: true });
    await seedDesignation(site);
    vi.stubEnv(MARKER, "1");
    expect(await runJson(site, "review", "status")).toMatchObject({
      authorizationServer: true,
      issuer: "https://vault.example",
      reviewPage: "https://vault.example/oauth/review",
      vaults: [{ id: "work", managedReview: true, activeDesignations: 1 }],
    });
    const off = writeSite(join(dir, "plain"), { as: false });
    expect(await runJson(off, "review", "status")).toMatchObject({
      authorizationServer: false,
      reviewPage: null,
    });
  });
});

describe("operator reports leave the store as they found it", () => {
  const migrations = (db: OauthDb) =>
    (db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get() as { n: number }).n;

  it("applies no pending migration from audit, status or check", async () => {
    const site = writeSite(dir);
    const id = await seedDesignation(site);
    const raw = await openConfiguredDatabase(site.cfg, "oauth.db");
    raw
      .prepare(
        "DELETE FROM schema_migrations WHERE version = (SELECT MAX(version) FROM schema_migrations)",
      )
      .run();
    const before = migrations(raw);
    raw.close?.();
    await run(site, "review", "audit");
    await run(site, "review", "status");
    await check(site, id);
    const after = await openConfiguredDatabase(site.cfg, "oauth.db", { readonly: true });
    expect(migrations(after)).toBe(before);
    after.close?.();
  });
});
