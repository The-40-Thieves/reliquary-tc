// Writer accounting for a marked managed-review runtime, at the tool surface.
//
// Every registered mutating tool has one scenario below, and every scenario is run twice against
// the real composition root built from the deployment template with the marker set:
//
//   * a CONTROL run with write ownership held, which shows what the call does to the vault;
//   * a run with write ownership LOST, where a call that succeeded in the control run must refuse,
//     must have consulted the ownership check, and must leave every byte of the vault as it was.
//     That holds for a call that only writes the cache too: a marked runtime that has lost
//     ownership runs no mutating tool at all.
//
// The control run is what keeps the second run honest: a call that fails validation, or never
// reaches storage, would "refuse" for a reason that has nothing to do with ownership. Scenarios
// that do not write the vault say why (EXPECT), and the control run holds them to it.
//
// Limits. The ownership check is the test's switch, not the native Linux lease, and the template is
// checked against test directories (managed-marked-runtime-mocks.ts). One input per tool is not
// every path through that tool. This shows the guarded boundary is reached from the tool surface;
// it is not acceptance of the deployment.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isMutatingScope, type ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { provisionCacheDb } from "../src/db/provision";
import { issueElicitToken } from "../src/elicit";
import type { CallerContext } from "../src/mcp/registry";
import type { ServerRuntime } from "../src/runtime/server-runtime";
import { openMemoryDb } from "./helpers";
import {
  buildMarkedRuntime,
  type MarkedSite,
  makeMarkedSite,
  markedConfig,
} from "./managed-marked-runtime-fixture";
import { owned, VAULT_ID } from "./managed-marked-runtime-mocks";
import { SCENARIOS, type World } from "./managed-writer-scenarios";
import { VAULT_BINARY, VAULT_FILES } from "./managed-writer-vault";

vi.mock("../src/runtime/managed-review-config", async (importOriginal) =>
  (await import("./managed-marked-runtime-mocks")).templateCheckAtTestPaths(await importOriginal()),
);
vi.mock("../src/runtime/managed-review-ownership", async () =>
  (await import("./managed-marked-runtime-mocks")).ownershipFromTestSwitch(),
);

const LOST = "managed write ownership unavailable";

let site: MarkedSite;
let runtime: ServerRuntime;
let ctx: CallerContext;
let serial = 0;

beforeAll(async () => {
  site = makeMarkedSite();
  // The hardened profile reads and writes nothing without an explicit whitelist.
  // Rate limits are off: the file makes several hundred calls in a few seconds.
  const config = markedConfig(site, {
    root: { acl: { readPaths: ["**"], writePaths: ["**"] }, throttle: { enabled: false } },
    vault: { wiki: { folder: "wiki" } },
  });
  runtime = await buildMarkedRuntime(config);
  const db = openMemoryDb();
  provisionCacheDb(db);
  ctx = {
    caller: "test",
    authenticated: true,
    grantedScopes: new Set(["*"]),
    vaultId: VAULT_ID,
    db,
  };
});

afterAll(async () => {
  owned.held = true;
  await runtime?.close("test cleanup");
  vi.unstubAllEnvs();
  site?.cleanup();
});

function plantVault(): void {
  for (const name of readdirSync(site.vaultDir))
    rmSync(join(site.vaultDir, name), { recursive: true, force: true });
  const files: [string, string | Buffer][] = [
    ...Object.entries(VAULT_FILES),
    ...Object.entries(VAULT_BINARY).map(([rel, b64]): [string, Buffer] => [
      rel,
      Buffer.from(b64, "base64"),
    ]),
  ];
  for (const [rel, bytes] of files) {
    const abs = join(site.vaultDir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, bytes);
  }
}

/** One hash over every path and every byte under the vault root. */
function vaultDigest(dir = site.vaultDir, hash = createHash("sha256")): string {
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    hash.update(`${abs.slice(site.vaultDir.length)}\n`);
    if (lstatSync(abs).isDirectory()) vaultDigest(abs, hash);
    else hash.update(readFileSync(abs));
  }
  return dir === site.vaultDir ? hash.digest("hex") : "";
}

/** Dispatch, answering a confirmation request the way a confirming human's client would. */
async function call(name: string, input: Record<string, unknown>): Promise<ToolResult> {
  const first = await runtime.registry.dispatch(name, input, ctx);
  if (first.ok || first.error.code !== "elicit_required") return first;
  const argsHash = (first.error.details as { args_hash?: string } | undefined)?.args_hash;
  if (!argsHash) throw new Error(`${name}: elicit_required with no args_hash`);
  const elicitToken = issueElicitToken(ctx.db, {
    vaultId: VAULT_ID,
    toolName: name,
    argsHash,
    caller: ctx.caller,
  });
  return runtime.registry.dispatch(name, input, { ...ctx, elicitToken });
}

async function observe(name: string, held: boolean) {
  const scenario = SCENARIOS[name];
  if (!scenario) throw new Error(`no scenario for ${name}`);
  plantVault();
  owned.held = true;
  serial += 1;
  const world: World = { vault: VAULT_ID, tag: `r${serial}`, call };
  const input = await scenario.input(world);
  const before = vaultDigest();
  owned.held = held;
  owned.checks = 0;
  try {
    const result = await call(name, input);
    return { result, changed: vaultDigest() !== before, checks: owned.checks };
  } finally {
    owned.held = true;
  }
}

const errorOf = (result: ToolResult) => (result.ok ? undefined : result.error);

function mutatingTools(): string[] {
  return runtime.registry
    .list()
    .filter((d) => d.destructive === true || d.requiredScopes.some(isMutatingScope))
    .map((d) => d.name)
    .sort();
}

/**
 * Whether a call wrote nothing it was asked to. A bulk tool answers ok with one outcome per item,
 * so there a refusal is every item failing.
 */
function refusedEverything(result: ToolResult): boolean {
  if (!result.ok) return true;
  const data = result.data as { succeeded?: number; failed?: number };
  return data.succeeded === 0 && (data.failed ?? 0) > 0;
}

describe("marked runtime: every registered mutating tool is accounted for", () => {
  it("has exactly one scenario per registered mutating tool", () => {
    expect(Object.keys(SCENARIOS).sort()).toEqual(mutatingTools());
  });

  it("covers the vault writers, not only refusals", () => {
    const count = (expect: string) =>
      Object.values(SCENARIOS).filter((s) => s.expect === expect).length;
    expect(count("writes-vault")).toBeGreaterThanOrEqual(40);
    expect(count("no-vault-write")).toBeGreaterThanOrEqual(5);
  });

  it("still serves reads, and still refuses a caller without the scope first, once ownership is lost", async () => {
    plantVault();
    owned.held = false;
    try {
      const read = await call("read_note", { vault: VAULT_ID, path: "a.md" });
      expect(errorOf(read)).toBeUndefined();
      const unscoped = { ...ctx, grantedScopes: new Set(["read:notes"]) };
      const denied = await runtime.registry.dispatch(
        "set_goal",
        { vault: VAULT_ID, text: "a goal" },
        unscoped,
      );
      expect(errorOf(denied)?.code).toBe("forbidden");
      expect(JSON.stringify(denied)).not.toContain(LOST);
    } finally {
      owned.held = true;
    }
  });
});

describe.each(Object.keys(SCENARIOS))("marked runtime: %s", (name) => {
  const expectation = () => SCENARIOS[name]?.expect;

  it("does in the control run what its scenario says", async () => {
    const { result, changed } = await observe(name, true);
    const want = expectation();
    if (want === "writes-vault") {
      expect(errorOf(result)).toBeUndefined();
      expect(refusedEverything(result)).toBe(false);
      expect(changed).toBe(true);
    } else if (want === "no-vault-write") {
      expect(errorOf(result)).toBeUndefined();
      expect(changed).toBe(false);
    } else {
      expect(errorOf(result)?.code).toBe(want?.refused);
      expect(changed).toBe(false);
    }
  });

  it("refuses, and changes nothing in the vault, once write ownership is lost", async () => {
    const { result, changed, checks } = await observe(name, false);
    expect(changed).toBe(false);
    expect(refusedEverything(result)).toBe(true);
    // A tool the template turns off refused in the control run too, and may still say why.
    if (typeof expectation() === "object") return;
    expect(checks).toBeGreaterThan(0);
    expect(JSON.stringify(result)).toContain(LOST);
    // A bulk tool reports the refusal once per item. Every other tool answers with it directly.
    if (result.ok) return;
    expect(result.error).toMatchObject({ code: "internal_error", message: LOST });
  });
});
