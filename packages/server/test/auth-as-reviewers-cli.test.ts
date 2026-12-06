import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { expect, it, vi } from "vitest";
import { FolderAcl } from "../src/acl";
import { reviewerReadPolicyMatches } from "../src/auth/as-reviewer-designations";
import { openOauthDb } from "../src/auth/oauth-db";
import { parseCliArgs } from "../src/cli/args";
import { run_auth } from "../src/cli/commands/auth";
import { makeTempDir, rmTemp } from "./tmp";

type Parsed = ReturnType<typeof ServerConfigSchema.parse>;
type OauthDb = Awaited<ReturnType<typeof openOauthDb>>["db"];
type Candidate = ReturnType<typeof reviewerCandidate>;

const REFUSED = "Reviewer designation unavailable";

function writeReviewerFixture(dir: string): { vault: string; configPath: string; cfg: Parsed } {
  const vault = join(dir, "vault");
  mkdirSync(vault);
  writeFileSync(join(vault, "agenda.md"), "Meeting agenda");
  writeFileSync(join(vault, "draft.md"), "Draft");
  const raw = {
    vaults: [{ id: "work", path: vault }],
    cacheDir: join(dir, "cache"),
    auth: {
      mode: "jwt",
      resource: "https://vault.example/mcp",
      as: {
        enabled: true,
        issuer: "https://vault.example",
        clients: [
          { clientId: "client", name: "Writer", redirectUris: ["https://app.example/cb"] },
          {
            clientId: "reader-client",
            name: "Reader",
            redirectUris: ["https://reader.example/cb"],
          },
        ],
      },
    },
  };
  const configPath = join(dir, "config.json");
  writeFileSync(configPath, JSON.stringify(raw));
  const cfg = ServerConfigSchema.parse(raw);
  mkdirSync(cfg.cacheDir);
  return { vault, configPath, cfg };
}

async function seedReviewerGrants(cfg: Parsed): Promise<void> {
  const store = await openOauthDb(cfg);
  try {
    store.db
      .prepare(
        "INSERT INTO users (sub, username, password_hash, scopes_allowed, vaults_allowed, created_at) VALUES ('u', 'operator', 'test-placeholder', 'read:notes,write:notes', 'work', 1)",
      )
      .run();
    store.db
      .prepare(
        "INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, vault, created_at) VALUES ('g', 'u', 'client', 'https://app.example/cb', 'read:notes write:notes', 'https://vault.example/mcp', 'work', 1)",
      )
      .run();
    store.db
      .prepare(
        "INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, vault, created_at) VALUES ('reader', 'u', 'reader-client', 'https://reader.example/cb', 'read:notes', 'https://vault.example/mcp', 'work', 1)",
      )
      .run();
    store.db
      .prepare(
        "INSERT INTO users (sub, username, password_hash, scopes_allowed, created_at) VALUES ('n', 'noread', 'test-placeholder', 'write:notes', 1)",
      )
      .run();
    store.db
      .prepare(
        "INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, created_at) VALUES ('unbound', 'u', 'client', 'https://app.example/cb', 'write:notes', 'https://vault.example/mcp', 1)",
      )
      .run();
    store.db
      .prepare(
        "INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, vault, created_at) VALUES ('writeonly', 'u', 'client', 'https://app.example/cb', 'write:notes', 'https://vault.example/mcp', 'work', 1)",
      )
      .run();
  } finally {
    store.close();
  }
}

async function reviewerCommand(capture: { output: string }, configPath: string, ...args: string[]) {
  capture.output = "";
  const parsed = parseCliArgs([
    "auth",
    "as",
    "reviewers",
    ...args,
    "--config",
    configPath,
    "--json",
  ]);
  expect(parsed.kind).toBe("auth");
  if (parsed.kind !== "auth") throw new Error("expected auth command");
  await run_auth(parsed);
  return JSON.parse(capture.output);
}

async function expectRefused(
  add: (grant: string, user?: string, readGrant?: string) => Promise<unknown>,
): Promise<void> {
  await expect(add("missing")).rejects.toThrow(REFUSED);
  await expect(add("unbound")).rejects.toThrow(REFUSED);
  await expect(add("writeonly")).rejects.toThrow(REFUSED);
  await expect(add("g", "noread")).rejects.toThrow(REFUSED);
  await expect(add("g", "operator", "g")).rejects.toThrow(REFUSED);
  await expect(add("g", "operator", "missing")).rejects.toThrow(REFUSED);
}

function reviewerCandidate(cfg: Parsed, vault: string, designationId: string) {
  const as = cfg.auth.as;
  if (!as) throw new Error("missing test AS configuration");
  return {
    designationId,
    operatorSub: "u",
    caller: {
      grantId: "g",
      callerSub: "u",
      clientId: "client",
      vault: "work",
      resource: "https://vault.example/mcp",
    },
    root: vault,
    as,
    now: 20,
    acl: new FolderAcl({
      readOnly: false,
      defaultScopes: [],
      rules: [],
      readPaths: ["agenda.md"],
    }),
  };
}

function expectReadPolicy(db: OauthDb, candidate: Candidate, itemId: string): void {
  expect(db.prepare("SELECT scope, revoked_at FROM grants WHERE id = 'g'").get()).toEqual({
    scope: "read:notes write:notes",
    revoked_at: null,
  });
  expect(reviewerReadPolicyMatches(db, { ...candidate, path: "agenda.md" })).toBe(true);
  db.prepare("UPDATE grants SET scope = 'write:notes' WHERE id = 'g'").run();
  expect(reviewerReadPolicyMatches(db, { ...candidate, path: "agenda.md" })).toBe(false);
  db.prepare("UPDATE grants SET scope = 'read:notes write:notes' WHERE id = 'g'").run();
  expect(reviewerReadPolicyMatches(db, { ...candidate, path: "agenda.md" })).toBe(true);
  expect(
    reviewerReadPolicyMatches(db, {
      ...candidate,
      as: {
        ...candidate.as,
        clients: candidate.as.clients.filter((c) => c.clientId !== "reader-client"),
      },
      path: "agenda.md",
    }),
  ).toBe(false);
  expect(
    reviewerReadPolicyMatches(db, {
      ...candidate,
      caller: { ...candidate.caller, resource: "https://second.example/mcp" },
      path: "agenda.md",
    }),
  ).toBe(false);
  expect(reviewerReadPolicyMatches(db, { ...candidate, path: "draft.md" })).toBe(false);
  expect(
    reviewerReadPolicyMatches(db, {
      ...candidate,
      designationId: itemId,
      path: "agenda.md",
    }),
  ).toBe(false);
  db.prepare("UPDATE grants SET revoked_at = 10 WHERE id = 'reader'").run();
  expect(reviewerReadPolicyMatches(db, { ...candidate, path: "agenda.md" })).toBe(false);
}

it("records explicit reviewer designations with a durable administrative history", async () => {
  const dir = makeTempDir("as-reviewers-");
  const { vault, configPath, cfg } = writeReviewerFixture(dir);
  await seedReviewerGrants(cfg);
  const capture = { output: "" };
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    capture.output += String(s);
    return true;
  });
  const command = (...args: string[]) => reviewerCommand(capture, configPath, ...args);
  try {
    expect(await command("list")).toEqual([]);
    const add = (grant: string, user = "operator", readGrant = "reader") =>
      command("add", grant, "--user", user, "--read-grant", readGrant);
    const item = await add("g");
    expect(item).toMatchObject({
      operatorSub: "u",
      grantId: "g",
      readGrantId: "reader",
      vault: "work",
      operation: "write_note",
      revokedAt: null,
    });
    const again = await add("g");
    expect(again.id).toBe(item.id);
    await expectRefused(add);
    expect(await command("list")).toMatchObject([item]);
    await command("revoke", item.id);
    expect(await command("list")).toEqual([]);
    expect(await command("list", "--all")).toMatchObject([
      { id: item.id, revokedAt: expect.any(Number) },
    ]);
    const renewed = await add("g");
    expect(renewed.id).not.toBe(item.id);
    expect(await command("list")).toMatchObject([renewed]);
    const reopened = await openOauthDb(cfg);
    try {
      const candidate = reviewerCandidate(cfg, vault, renewed.id as string);
      expectReadPolicy(reopened.db, candidate, item.id);
      await expect(add("g")).rejects.toThrow(REFUSED);
    } finally {
      reopened.close();
    }
  } finally {
    spy.mockRestore();
    rmTemp(dir);
  }
});

it("requires unambiguous reviewer administration arguments", () => {
  for (const args of [
    ["add", "g"],
    ["add", "g", "--user", "operator"],
    ["add", "g", "--user", "operator", "--user", "other"],
    ["list", "--unknown-config", "work.json"],
    ["list", "--unsupported"],
    ["revoke"],
    ["revoke", "one", "two"],
  ]) {
    expect(parseCliArgs(["auth", "as", "reviewers", ...args])).toMatchObject({ kind: "error" });
  }
});
