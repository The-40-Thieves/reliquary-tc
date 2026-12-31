// Hosted boards in the vault ledger, from the server's config: which boards a round anchors, what it
// says about one it cannot read, and what `ledger verify` makes of the same files. The boards'
// databases are made here; bun-smoke/boards-ledger.test.ts has a board a real host wrote.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run_ledger } from "../src/cli/commands/ledger";
import { type Anchorer, type LedgerGit, readLedger } from "../src/ledger/anchor";
import { inspectLedger } from "../src/ledger/inspect";
import { parseLedger } from "../src/ledger/line";
import { type LedgerDeps, startLedger } from "../src/ledger/wiring";
import { deployBoard, randomSeed } from "./board-receipts-fixture";
import { openMemoryDb } from "./helpers";
import { makeTempDir, rmTemp } from "./tmp";

const git: LedgerGit = {
  status: async () => ({ staged: [], changed: [], stagedOutside: 0 }),
  stage: async () => {},
  commit: async () => {},
};
vi.mock("../src/ledger/git", () => ({ bridgeLedgerGit: () => git }));

const A = "01J0000000000000000000000A";
const B = "01J0000000000000000000000B";
const NO_KEY = "this server holds no signing key for the board";

const dirs: string[] = [];
const running: Anchorer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  for (const a of running.splice(0)) {
    a.abandon();
    await a.close();
  }
  for (const d of dirs.splice(0)) rmTemp(d);
});
const tmp = () => {
  const d = makeTempDir("obtc-ledger-boards-");
  dirs.push(d);
  return d;
};

/** The config of a server that hosts A and B for the vault "team" and anchors that vault. */
function serverConfig(over: Record<string, unknown> = {}) {
  const root = tmp();
  const hosted = [A, B].map((id) => ({ id, vault: "team", folder: "coord" }));
  const raw = {
    vaults: [
      { id: "team", path: root },
      { id: "other", path: tmp() },
    ],
    cacheDir: tmp(),
    auth: { mode: "jwt", jwtSecret: "s".repeat(48), resource: "https://boards.test/mcp" },
    boards: { hosted },
    ledger: { vaults: ["team"] },
    ...over,
  };
  return { raw, config: ServerConfigSchema.parse(raw), root };
}

/** Starts the ledger as the server does, with provenance off. */
function start(config: ReturnType<typeof serverConfig>["config"]) {
  const logs: string[] = [];
  const deps = {
    db: openMemoryDb(),
    vaultRegistry: {
      resolve: (id: string) => ({ id, root: config.vaults.find((v) => v.id === id)?.path }),
    },
    bridges: { m4Deps: {} },
    governance: {},
    log: (m: string) => logs.push(m),
  } as unknown as LedgerDeps;
  const anchorer = startLedger(config, deps, []);
  if (anchorer === undefined) throw new Error("no ledger");
  running.push(anchorer);
  return { anchorer, logs };
}

/** Boards A and B with two receipts each, and the ledger over them. The start's log line is gone. */
async function hosting() {
  const { config, raw, root } = serverConfig();
  const a = await deployBoard(config, A, 2);
  const b = await deployBoard(config, B, 2);
  const { anchorer, logs } = start(config);
  logs.length = 0;
  const anchors = () => parseLedger(readLedger(root)).lines.map((l) => `${l.chain}@${l.head_seq}`);
  return { config, raw, root, a, b, anchorer, logs, anchors };
}

const notAnchored = (board: string, why: string) =>
  `[ledger] vault team: board:${board} is not anchored: ${why}`;

describe("anchoring the hosted boards", () => {
  it("writes one line per board whose receipts moved, which verifies under the board's key", async () => {
    const s = await hosting();
    await s.anchorer.anchor();
    await s.anchorer.anchor();
    expect(s.anchors()).toEqual([`board:${A}@2`, `board:${B}@2`]);
    await s.a.append();
    await s.anchorer.anchor();
    expect(s.anchors()).toEqual([`board:${A}@2`, `board:${B}@2`, `board:${A}@3`]);
    expect(s.logs).toEqual([]);
    expect(await inspectLedger(s.config, "team")).toMatchObject({
      ok: true,
      report: { checked: 3, unknown: {}, issues: [] },
    });
  });

  it("holds no board file open between rounds, and reports a deleted one once", async () => {
    const s = await hosting();
    await s.anchorer.anchor();
    // No retry: on Windows a file that is still open cannot be deleted.
    rmSync(s.a.path);
    expect(existsSync(s.a.path)).toBe(false);
    for (let i = 0; i < 3; i++) {
      // Each round commits an anchor of B, which must not make A's report new again.
      await s.b.append();
      await s.anchorer.anchor();
    }
    expect(s.anchors()).toEqual([`board:${A}@2`, ...[2, 3, 4, 5].map((n) => `board:${B}@${n}`)]);
    const why = `its database ${s.a.path} does not exist`;
    expect(s.logs).toEqual([notAnchored(A, why)]);
    expect((await inspectLedger(s.config, "team")).report).toMatchObject({
      unknown: {},
      issues: [{ chain: `board:${A}`, problem: `${why}, so its anchors (1) are not checked` }],
    });
  });

  type Hosting = Awaited<ReturnType<typeof hosting>>;
  it.each<[string, (s: Hosting) => unknown, string]>([
    ["has no key", (s) => s.a.keys.remove(A), NO_KEY],
    [
      "has a file that is no database",
      (s) => writeFileSync(s.a.path, "x".repeat(4096)),
      "readonly open failed",
    ],
    [
      "has no receipts table",
      (s) => s.a.write((db) => db.exec("DROP TABLE receipts")),
      "no such table",
    ],
    [
      "has a last receipt another key signed",
      (s) => s.a.append(randomSeed()),
      "its last receipt is not signed with the board's key",
    ],
    [
      "has a changed last receipt",
      (s) => s.a.write((db) => db.exec("UPDATE receipts SET body = '{}' WHERE seq = 2")),
      "its last receipt is not the one the board recorded",
    ],
  ])("skips a board that %s, says so once and anchors the other", async (_what, spoil, why) => {
    const s = await hosting();
    await spoil(s);
    await s.anchorer.anchor();
    await s.anchorer.anchor();
    expect(s.anchors()).toEqual([`board:${B}@2`]);
    expect(s.logs).toEqual([expect.stringContaining(why)]);
    expect(s.logs[0]).toContain(notAnchored(A, ""));
    // An issue although the ledger holds no anchor of the board.
    const { ok, report } = await inspectLedger(s.config, "team");
    expect(ok).toBe(false);
    expect(report.issues).toEqual([{ chain: `board:${A}`, problem: expect.stringContaining(why) }]);
  });

  it("skips the boards when none can be opened read only", async () => {
    const s = await hosting();
    vi.stubEnv("RELIQUARY_TC_FORCE_READONLY_OPEN_THROW", "1");
    await s.anchorer.anchor();
    expect(s.anchors()).toEqual([]);
    expect(s.logs).toEqual([
      expect.stringContaining(notAnchored(A, "unable to open database file")),
      expect.stringContaining(notAnchored(B, "unable to open database file")),
    ]);
    vi.unstubAllEnvs();
    await s.anchorer.anchor();
    expect(s.anchors()).toHaveLength(2);
  });

  it("does not anchor a board file that was rolled back", async () => {
    const s = await hosting();
    await s.anchorer.anchor();
    await s.a.write((db) => db.exec("DELETE FROM receipts WHERE seq = 2"));
    await s.anchorer.anchor();
    expect(s.anchors()).toHaveLength(2);
    expect(s.logs).toEqual([
      notAnchored(A, "it no longer holds receipt 2, which the ledger anchored"),
    ]);
  });
});

describe("starting the ledger over boards", () => {
  const off = "[ledger] provenance is off (provenance.enabled), so the ledger";
  const outside = (id: string) =>
    `[ledger] board ${id}: its vault other is not in ledger.vaults, so its receipts are not anchored`;
  const on = (id: string, vault: string) => ({ id, vault, folder: "coord" });

  it.each([
    ["a board of a listed vault", [on(A, "team")], [`${off} anchors only boards`]],
    [
      "boards of a vault that is not listed",
      [on(A, "other"), on(B, "other")],
      [`${off} has no chain to anchor`, outside(A), outside(B)],
    ],
  ])("says at start what is not anchored: %s", (_what, hosted, lines) => {
    expect(start(serverConfig({ boards: { hosted } }).config).logs).toEqual(lines);
  });
});

describe("ledger verify over boards", () => {
  async function verify(s: Awaited<ReturnType<typeof hosting>>) {
    const configPath = join(tmp(), "config.json");
    writeFileSync(configPath, JSON.stringify(s.raw));
    let printed = "";
    vi.spyOn(process.stdout, "write").mockImplementation((c) => {
      printed += String(c);
      return true;
    });
    await run_ledger({ kind: "ledger", sub: "verify", vault: "team", configPath, json: false });
    return printed;
  }

  it("checks the anchors of the configured boards and leaves other chains unknown", async () => {
    const s = await hosting();
    await s.anchorer.anchor();
    s.raw.boards.hosted.pop();
    expect(await verify(s)).toBe(
      `vault team: 1 anchor checked: OK\n  board:${B}: 1 anchor not checked here\n`,
    );
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    [
      "a changed receipt",
      "UPDATE receipts SET body = '{}' WHERE seq = 2",
      `line 1 board:${A}: the chain's record at seq 2 is not the anchored one`,
    ],
    [
      "a rolled-back file",
      "DELETE FROM receipts WHERE seq > 1",
      `line 1 board:${A}: the chain no longer reaches seq 2`,
    ],
  ])("fails for %s", async (_what, sql, problem) => {
    const s = await hosting();
    await s.anchorer.anchor();
    await s.a.append();
    await s.a.write((db) => db.exec(sql));
    const printed = await verify(s);
    expect(printed).toContain("vault team: 2 anchors checked: FAILED");
    expect(printed).toContain(problem);
    expect(process.exitCode).toBe(1);
  });

  it("names a board it cannot read, with no line of the ledger", async () => {
    const s = await hosting();
    s.a.keys.remove(A);
    expect(await verify(s)).toBe(
      `vault team: 0 anchors checked: FAILED\n  board:${A}: ${NO_KEY}\n`,
    );
    expect(process.exitCode).toBe(1);
  });
});
