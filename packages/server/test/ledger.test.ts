// The vault ledger (caravanserai design 0004, section 7): anchors are written and committed, nothing
// is anchored when no head moved, the user's staged work is never swept into an anchor commit, and
// the verifier catches a chain rewritten, truncated or forked after it was anchored.
import { randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BoardKeyStore,
  boardKeyId,
  signWithBoardSeed,
  verifyBoardSignature,
} from "../src/auth/board-keys";
import { Anchorer, type LedgerGit, type LedgerVault, readLedger } from "../src/ledger/anchor";
import {
  boardChain,
  type ChainRecord,
  type LedgerChain,
  provenanceChain,
} from "../src/ledger/chains";
import { formatLine, LEDGER_PATH, ledgerMessage, parseLedger } from "../src/ledger/line";
import { verifyLedger } from "../src/ledger/verify";
import { registrySignerSource } from "../src/provenance/signer";
import { appendProvenance } from "../src/provenance/store";
import { installManagedWriteOwnership } from "../src/vault/managed-write-ownership";
import { provenanceFixture } from "./provenance-helpers";
import { makeTempDir, rmTemp } from "./tmp";

const BOARD = "01J0000000000000000000000A";
const T0 = new Date("2026-12-18T00:00:00.000Z");

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmTemp(d);
});
const tempRoot = () => {
  const d = makeTempDir("obtc-ledger-");
  temps.push(d);
  return d;
};

/** An in-memory board key store holding one seed per board. */
function memoryKeys(seeds: Record<string, Uint8Array> = {}): BoardKeyStore {
  const map = new Map(Object.entries(seeds));
  return {
    create: (b, s) => void map.set(b, s),
    load: (b) => map.get(b),
    remove: (b) => void map.delete(b),
  };
}

/** A board's receipt chain as a plain list of hashes, seq 1 first. */
function receipts(hashes: string[]) {
  return {
    hashes,
    head: () =>
      hashes.length === 0
        ? undefined
        : { seq: hashes.length, hash: hashes[hashes.length - 1] as string },
    recordAt: (seq: number): ChainRecord => {
      const h = hashes[seq - 1];
      return h === undefined ? "missing" : { hash: h };
    },
  };
}

/** Chains that need no closing. */
const opened = async (chains: LedgerChain[]) => ({ chains, unreadable: [], close: () => {} });

const hash = (n: number) => n.toString(16).padStart(64, "0");

function fakeGit(staged: string[] = []) {
  const calls: string[] = [];
  const changed: string[] = [];
  const outside = { n: 0 };
  const git: LedgerGit = {
    status: async () => ({
      staged: [...staged],
      changed: [...changed],
      stagedOutside: outside.n,
    }),
    stage: async (p) => void calls.push(`stage ${p}`),
    commit: async (m) => void calls.push(`commit ${m}`),
  };
  return { git, calls, staged, changed, outside };
}

function setup(opts: { git?: LedgerGit | string; chains?: LedgerChain[]; leader?: boolean } = {}) {
  const root = tempRoot();
  const seed = new Uint8Array(randomBytes(32));
  const keys = memoryKeys({ [BOARD]: seed });
  const chain = receipts([hash(1), hash(2)]);
  const board = boardChain({ board: BOARD, keys, receipts: chain });
  const g = fakeGit();
  const logs: string[] = [];
  const vault: LedgerVault = {
    id: "team",
    root,
    open: () => opened(opts.chains ?? [board]),
    git: () => opts.git ?? g.git,
  };
  let clock = T0.getTime();
  const anchorer = new Anchorer({
    vaults: [vault],
    intervalMs: 3_600_000,
    log: (m) => logs.push(m),
    now: () => {
      clock += 1000;
      return new Date(clock);
    },
    ...(opts.leader === undefined ? {} : { isLeader: () => opts.leader as boolean }),
  });
  const ledger = () => parseLedger(readLedger(root));
  return { root, keys, chain, board, g, logs, anchorer, ledger };
}

describe("anchoring chain heads", () => {
  it("writes a signed anchor for a moved head and commits only the ledger", async () => {
    const s = setup();
    await s.anchorer.anchor();
    const { lines, bad } = s.ledger();
    expect(bad).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ chain: `board:${BOARD}`, head_seq: 2, head_hash: hash(2) });
    expect(s.g.calls).toEqual([
      `stage ${LEDGER_PATH}`,
      `commit reliquary-tc: anchor board:${BOARD}@2`,
    ]);
    const report = verifyLedger(s.ledger(), new Map([[s.board.chain, s.board]]));
    expect(report).toMatchObject({ checked: 1, issues: [] });
  });

  it("anchors nothing when no head moved, and anchors again once one does", async () => {
    const s = setup();
    await s.anchorer.anchor();
    await s.anchorer.anchor();
    expect(s.ledger().lines).toHaveLength(1);
    expect(s.g.calls).toHaveLength(2);
    s.chain.hashes.push(hash(3));
    await s.anchorer.anchor();
    expect(s.ledger().lines.map((l) => l.head_seq)).toEqual([2, 3]);
    expect(s.g.calls.at(-1)).toBe(`commit reliquary-tc: anchor board:${BOARD}@3`);
  });

  it("leaves the commit for later while other files are staged", async () => {
    const s = setup();
    s.g.staged.push("notes/draft.md");
    await s.anchorer.anchor();
    await s.anchorer.anchor();
    expect(s.ledger().lines).toHaveLength(1);
    expect(s.g.calls).toEqual([]);
    expect(s.logs.filter((l) => l.includes("other staged file"))).toHaveLength(1);
    s.g.staged.splice(0);
    await s.anchorer.anchor();
    expect(s.ledger().lines).toHaveLength(1);
    expect(s.g.calls).toEqual([
      `stage ${LEDGER_PATH}`,
      `commit reliquary-tc: anchor board:${BOARD}@2`,
    ]);
  });

  it("leaves the commit for later while files outside the vault are staged in its repository", async () => {
    const s = setup();
    s.g.outside.n = 2;
    await s.anchorer.anchor();
    await s.anchorer.anchor();
    expect(s.g.calls).toEqual([]);
    expect(s.logs.filter((l) => l.includes("outside the vault"))).toHaveLength(1);
    s.g.outside.n = 0;
    await s.anchorer.anchor();
    expect(s.g.calls.at(-1)).toBe(`commit reliquary-tc: anchor board:${BOARD}@2`);
  });

  it("does not sweep a staged edit to the ledger file into an anchor commit", async () => {
    const s = setup();
    s.g.staged.push(LEDGER_PATH);
    await s.anchorer.anchor();
    expect(s.g.calls).toEqual([]);
    expect(s.logs.filter((l) => l.includes("ledger file is staged"))).toHaveLength(1);
    s.g.staged.splice(0);
    await s.anchorer.anchor();
    expect(s.g.calls.at(-1)).toBe(`commit reliquary-tc: anchor board:${BOARD}@2`);
  });

  it("commits ledger lines an earlier process wrote and never committed", async () => {
    const s = setup();
    s.g.staged.push("notes/draft.md");
    await s.anchorer.anchor();
    expect(s.g.calls).toEqual([]);
    // A restart: a fresh anchorer over the same vault, the user's file no longer staged.
    s.g.staged.splice(0);
    s.g.changed.push(LEDGER_PATH);
    const fresh = new Anchorer({
      vaults: [{ id: "team", root: s.root, open: () => opened([s.board]), git: () => s.g.git }],
      intervalMs: 3_600_000,
      log: (m) => s.logs.push(m),
    });
    await fresh.anchor();
    expect(s.ledger().lines).toHaveLength(1);
    expect(s.g.calls).toEqual([
      `stage ${LEDGER_PATH}`,
      "commit reliquary-tc: anchor uncommitted ledger lines",
    ]);
  });

  it("writes nothing once a managed runtime has lost vault write ownership", async () => {
    const s = setup();
    let owned = false;
    installManagedWriteOwnership(s.root, () => owned);
    try {
      await s.anchorer.anchor();
      expect(readLedger(s.root)).toBe("");
      expect(s.logs).toEqual(["[ledger] vault team: managed write ownership unavailable"]);
    } finally {
      owned = true;
    }
    await s.anchorer.anchor();
    expect(s.ledger().lines).toHaveLength(1);
  });

  it("is off, with one log line, when the vault has no git bridge", async () => {
    const s = setup({ git: "plugin git is not installed" });
    await s.anchorer.anchor();
    await s.anchorer.anchor();
    expect(readLedger(s.root)).toBe("");
    expect(s.logs).toEqual([
      "[ledger] anchoring is off for vault team: plugin git is not installed",
    ]);
  });

  it("does not anchor a chain whose key it does not hold", async () => {
    const s = setup();
    s.keys.remove(BOARD);
    await s.anchorer.anchor();
    await s.anchorer.anchor();
    expect(readLedger(s.root)).toBe("");
    expect(s.logs).toHaveLength(1);
    expect(s.logs[0]).toContain("no signing key");
  });

  it.each([
    [
      "is behind the last anchor",
      [hash(1)],
      "it no longer holds receipt 2, which the ledger anchored",
    ],
    [
      "replaced the anchored receipt",
      [hash(1), hash(20), hash(30)],
      "its receipt 2 is not the one the ledger anchored",
    ],
  ])("does not anchor a board that %s, and says so once", async (_what, hashes, why) => {
    const s = setup();
    await s.anchorer.anchor();
    s.chain.hashes.splice(0, 2, ...hashes);
    await s.anchorer.anchor();
    await s.anchorer.anchor();
    expect(s.ledger().lines.map((l) => l.head_seq)).toEqual([2]);
    const line = `[ledger] vault team: board:${BOARD} is not anchored: ${why}`;
    expect(s.logs).toEqual([line]);
    // Anchored again once its receipts follow from the anchor, and reported again if they stop to.
    s.chain.hashes.splice(0, 3, hash(1), hash(2), hash(3));
    await s.anchorer.anchor();
    expect(s.ledger().lines.map((l) => l.head_seq)).toEqual([2, 3]);
    s.chain.hashes.splice(1);
    await s.anchorer.anchor();
    expect(s.logs).toEqual([line, expect.stringContaining("no longer holds receipt 3")]);
  });

  it("closes the chains after each round, also when the ledger cannot be written", async () => {
    const s = setup();
    const folder = join(s.root, ".reliquary");
    let isOpen = 0;
    const anchorer = new Anchorer({
      vaults: [
        {
          id: "team",
          root: s.root,
          open: async () => {
            if (isOpen++ === 0 && s.logs.length === 0) writeFileSync(folder, "");
            return { ...(await opened([s.board])), close: () => void isOpen-- };
          },
          git: () => s.g.git,
        },
      ],
      intervalMs: 3_600_000,
      log: (m) => s.logs.push(m),
    });
    await anchorer.anchor();
    expect(s.logs).toEqual([expect.stringContaining("is not a plain folder")]);
    expect(isOpen).toBe(0);
    rmSync(folder);
    await anchorer.anchor();
    expect(s.ledger().lines).toHaveLength(1);
    expect(isOpen).toBe(0);
  });

  it("anchors one last time on close", async () => {
    const s = setup();
    s.anchorer.start();
    await s.anchorer.close();
    expect(s.ledger().lines).toHaveLength(1);
    expect(s.g.calls).toHaveLength(2);
  });

  function deferred() {
    let resolve: () => void = () => {};
    let reject: (e: Error) => void = () => {};
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  /** A git bridge whose `nth` call of `op` waits until the test settles it. */
  function heldGit(g: ReturnType<typeof fakeGit>, op: "status" | "stage" | "commit", nth: number) {
    const reached = deferred();
    const held = deferred();
    let count = 0;
    const hold = async (name: string) => {
      if (name !== op || ++count !== nth) return;
      reached.resolve();
      await held.promise;
    };
    const git: LedgerGit = {
      status: async () => {
        await hold("status");
        return g.git.status();
      },
      stage: async (p) => {
        await hold("stage");
        return g.git.stage(p);
      },
      commit: async (m) => {
        await hold("commit");
        return g.git.commit(m);
      },
    };
    return { git, reached: reached.promise, held };
  }

  it.each([
    ["signs nothing after the first status", "status", 1, 0, []],
    ["stages nothing after the second status", "status", 2, 1, []],
    // What the bridge was already asked for still happens: the stage here, the commit below.
    ["commits nothing after the stage", "stage", 1, 1, [`stage ${LEDGER_PATH}`]],
    [
      "asks for nothing after the commit",
      "commit",
      1,
      1,
      [`stage ${LEDGER_PATH}`, `commit reliquary-tc: anchor board:${BOARD}@2`],
    ],
  ] as const)("once abandoned, %s", async (_what, op, nth, anchors, calls) => {
    const g = fakeGit();
    const h = heldGit(g, op, nth);
    const s = setup({ git: h.git });
    // A round of the timer is still running when close() asks for the last one.
    const rounds = [s.anchorer.anchor(), s.anchorer.close()];
    await h.reached;
    s.anchorer.abandon();
    h.held.resolve();
    await Promise.all(rounds);
    expect(s.ledger().lines).toHaveLength(anchors);
    expect(g.calls).toEqual(calls);
    expect(s.logs).toEqual([]);
  });

  it("once abandoned, goes on to no other vault", async () => {
    const h = heldGit(fakeGit(), "status", 1);
    const asked: string[] = [];
    const vault = (id: string, git: LedgerGit | string): LedgerVault => ({
      id,
      root: tempRoot(),
      open: () => opened([]),
      git: () => {
        asked.push(id);
        return git;
      },
    });
    const anchorer = new Anchorer({
      vaults: [vault("first", h.git), vault("second", "no bridge")],
      intervalMs: 3_600_000,
      log: () => {},
    });
    const closing = anchorer.close();
    await h.reached;
    anchorer.abandon();
    h.held.resolve();
    await closing;
    expect(asked).toEqual(["first"]);
  });

  it("logs no failure of a round that was abandoned", async () => {
    const h = heldGit(fakeGit(), "status", 1);
    const s = setup({ git: h.git });
    const closing = s.anchorer.close();
    await h.reached;
    s.anchorer.abandon();
    h.held.reject(new Error("the bridge timed out"));
    await closing;
    expect(s.logs).toEqual([]);
  });

  it("anchors only on the leader", async () => {
    const s = setup({ leader: false });
    await s.anchorer.anchor();
    expect(readLedger(s.root)).toBe("");
  });

  it("logs a git failure once and commits the waiting anchor on a later round", async () => {
    const s = setup();
    let fail = true;
    const git: LedgerGit = {
      ...s.g.git,
      commit: async (m) => {
        if (fail) throw new Error("git_error: index.lock exists");
        s.g.calls.push(`commit ${m}`);
      },
    };
    const t = setup({ git });
    await t.anchorer.anchor();
    await t.anchorer.anchor();
    expect(t.logs).toEqual(["[ledger] vault team: git_error: index.lock exists"]);
    fail = false;
    await t.anchorer.anchor();
    expect(s.g.calls.at(-1)).toBe(`commit reliquary-tc: anchor board:${BOARD}@2`);
    expect(t.ledger().lines).toHaveLength(1);
  });
});

describe("verifying a ledger", () => {
  async function anchored() {
    const s = setup();
    await s.anchorer.anchor();
    s.chain.hashes.push(hash(3), hash(4));
    await s.anchorer.anchor();
    return s;
  }
  const check = (s: Awaited<ReturnType<typeof anchored>>) =>
    verifyLedger(s.ledger(), new Map([[s.board.chain, s.board]]));

  /** An anchor signed by `chain`, whatever the chain holds. */
  const anchorOf = (chain: LedgerChain, seq: number, head_hash: string) => {
    const ts = "2026-12-18T01:00:00.000Z";
    const fields = { ts, chain: chain.chain, head_seq: seq, head_hash };
    const signed = chain.sign(ledgerMessage(fields)) as { kid: string; sig: string };
    return formatLine({ ...fields, ...signed });
  };
  /** The report on the ledger with one more line. */
  const checkWith = (s: Awaited<ReturnType<typeof anchored>>, line: string) =>
    verifyLedger(parseLedger(readLedger(s.root) + line), new Map([[s.board.chain, s.board]]));

  it("accepts anchors that match the chain", async () => {
    const s = await anchored();
    expect(check(s)).toMatchObject({ checked: 2, pruned: 0, unknown: {}, issues: [] });
  });

  it("catches a chain rewritten after it was anchored", async () => {
    const s = await anchored();
    s.chain.hashes[1] = hash(99);
    expect(check(s).issues).toEqual([
      expect.objectContaining({
        line: 1,
        problem: expect.stringContaining("history was rewritten"),
      }),
    ]);
  });

  it("catches a chain truncated after it was anchored", async () => {
    const s = await anchored();
    s.chain.hashes.splice(2);
    expect(check(s).issues).toEqual([
      expect.objectContaining({ line: 2, problem: expect.stringContaining("truncated") }),
    ]);
  });

  it("refuses an anchor signed by any key but the board's own", async () => {
    const s = await anchored();
    const other = boardChain({
      board: BOARD,
      keys: memoryKeys({ [BOARD]: new Uint8Array(randomBytes(32)) }),
      receipts: s.chain,
    });
    const report = checkWith(s, anchorOf(other, 4, hash(4)));
    expect(report.issues).toEqual([
      expect.objectContaining({ line: 3, problem: expect.stringContaining("does not verify") }),
    ]);
  });

  it("catches a fork from an earlier anchor", async () => {
    const s = await anchored();
    // The chain forks at seq 2: a different record there, and the new head anchored too.
    s.chain.hashes.splice(1, 3, hash(20), hash(30), hash(40));
    const { issues: found } = checkWith(s, anchorOf(s.board, 4, hash(40)));
    const issues = found.map((i) => [i.line, i.problem]);
    expect(issues).toEqual([
      [1, expect.stringContaining("history was rewritten")],
      [2, expect.stringContaining("history was rewritten")],
      [3, expect.stringContaining("forked")],
    ]);
  });

  it("reports an anchor whose record cannot be read, and goes on", async () => {
    const s = await anchored();
    const read = s.chain.recordAt;
    s.chain.recordAt = (seq) => {
      if (seq === 2) throw new Error("disk image is malformed");
      return read(seq);
    };
    const problem = "the chain's record at seq 2 cannot be read: disk image is malformed";
    expect(check(s)).toMatchObject({ checked: 2, issues: [{ line: 1, problem }] });
  });

  it("reports a line that is not an anchor and a chain it was given no source for", () => {
    const text = `not json\n${formatLine({ ts: "t", chain: "board:other", head_seq: 1, head_hash: hash(1), kid: "k", sig: "s" })}`;
    const report = verifyLedger(parseLedger(text), new Map());
    expect(report).toMatchObject({
      checked: 0,
      unknown: { "board:other": 1 },
      issues: [{ line: 1, problem: "not a ledger anchor" }],
    });
  });
});

describe("board signatures", () => {
  const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  /** The same bytes spelled with the last character's unused low bit set. */
  const respell = (s: string) => {
    const i = B64URL.indexOf(s.at(-1) as string);
    return s.slice(0, -1) + (B64URL[i ^ 1] as string);
  };

  it("accepts only the canonical spelling of a signature and of a key id", () => {
    const seed = new Uint8Array(randomBytes(32));
    const kid = boardKeyId(seed);
    const sig = signWithBoardSeed(seed, "m");
    expect(verifyBoardSignature(kid, "m", sig)).toBe(true);
    expect(Buffer.from(respell(sig), "base64url")).toEqual(Buffer.from(sig, "base64url"));
    expect(verifyBoardSignature(kid, "m", respell(sig))).toBe(false);
    expect(verifyBoardSignature(respell(kid), "m", sig)).toBe(false);
  });
});

describe("the provenance chain", () => {
  const input = (i: number) => ({
    vaultId: "team",
    ts: 1_800_000_000_000 + i,
    tool: "write_note",
    outcome: "ok" as const,
    paths: [{ path: `n${i}.md`, before: "absent" as const, after: "a".repeat(64) }],
    pathsOmitted: 0,
    verified: { host: "h", server_version: "0" },
    unauthenticated: {},
    self_reported: {},
  });

  it("anchors the vault's provenance head under the registry key and verifies it", async () => {
    const f = await provenanceFixture();
    const signer = registrySignerSource(f.registry);
    for (let i = 1; i <= 3; i++) appendProvenance(f.db, input(i), signer());
    const chain = provenanceChain({ db: f.db, vaultId: "team", signer, keys: f.resolveKey });
    const s = setup({ chains: [chain] });
    await s.anchorer.anchor();
    expect(s.ledger().lines).toEqual([
      expect.objectContaining({ chain: "provenance:team", head_seq: 3, kid: signer()?.kid }),
    ]);
    expect(verifyLedger(s.ledger(), new Map([[chain.chain, chain]]))).toMatchObject({
      checked: 1,
      issues: [],
    });
    // Rewriting the anchored record shows.
    f.db
      .prepare("UPDATE write_provenance SET hash = ? WHERE vault_id = 'team' AND seq = 3")
      .run(hash(7));
    expect(verifyLedger(s.ledger(), new Map([[chain.chain, chain]])).issues).toHaveLength(1);
  });

  it("does not anchor a head the provenance check refuses", async () => {
    const f = await provenanceFixture();
    const signer = registrySignerSource(f.registry);
    for (let i = 1; i <= 2; i++) appendProvenance(f.db, input(i), signer());
    f.db.prepare("DELETE FROM write_provenance WHERE vault_id = 'team' AND seq = 2").run();
    const chain = provenanceChain({ db: f.db, vaultId: "team", signer, keys: f.resolveKey });
    expect(chain.head()).toBeUndefined();
  });
});

describe("the ledger config", () => {
  const base = { vaults: [{ id: "team", path: "/tmp/team" }] };

  it("defaults the interval to 15 minutes", () => {
    const cfg = ServerConfigSchema.parse({ ...base, ledger: { vaults: ["team"] } });
    expect(cfg.ledger).toEqual({ vaults: ["team"], intervalMinutes: 15 });
  });

  it("refuses a vault that is not configured, or one listed twice", () => {
    const r = ServerConfigSchema.safeParse({
      ...base,
      ledger: { vaults: ["team", "team", "nope"] },
    });
    expect(r.success).toBe(false);
    const messages = r.success ? [] : r.error.issues.map((i) => i.message);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"team" is listed twice'),
        expect.stringContaining('"nope" is not a configured vault id'),
      ]),
    );
  });

  it("is absent unless configured", () => {
    expect(ServerConfigSchema.parse(base).ledger).toBeUndefined();
  });
});

describe("the ledger file", () => {
  it("lives at .reliquary/ledger.jsonl in the vault", async () => {
    const s = setup();
    await s.anchorer.anchor();
    expect(readFileSync(join(s.root, ".reliquary", "ledger.jsonl"), "utf8")).toMatch(
      /^\{"ts":"2026-12-18T00:00:01\.000Z","chain":"board:01J0000000000000000000000A","head_seq":2,/,
    );
  });
});
