// `reliquary-tc board holds|approve|deny` end to end against a real deployment directory: the
// operator lists held board writes, decides one, and the board's next identical retry gets it.
import { mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  BOARD_DECISION_TTL_MS,
  BOARD_HOLD_TTL_MS,
  boardApprovalGate,
  boardEnvelopeRef,
} from "../src/auth/board-approvals";
import { run_board } from "../src/cli/commands/board";
import { openDatabase } from "../src/db/open";
import { provisionAuthDb } from "../src/db/provision";
import { makeTempDir, rmTemp } from "./tmp";

// The account that runs the tests may have no name, so the lookup is always replaced.
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  userInfo: vi.fn(() => ({ username: "operator" })),
}));

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmTemp(d);
});

function deployment() {
  const root = makeTempDir("board-cli-");
  dirs.push(root);
  const vault = join(root, "vault");
  mkdirSync(vault);
  const cacheDir = join(root, "cache");
  mkdirSync(cacheDir);
  const configPath = join(root, "config.json");
  writeFileSync(configPath, JSON.stringify({ vaults: [{ id: "main", path: vault }], cacheDir }));
  return { cacheDir, configPath };
}

const envelope = {
  board: "01JF0000000000000000000000",
  sender: "alice",
  recipient: "bob",
  message_id: "m1",
  kind: "card.complete",
  payload: { card_id: "T" },
};

/** Opens auth.db the way the board host would, and runs `fn` with the gate over it. */
async function withGate(
  cacheDir: string,
  fn: (gate: ReturnType<typeof boardApprovalGate>) => void,
) {
  const db = await openDatabase(join(cacheDir, "auth.db"));
  try {
    provisionAuthDb(db);
    fn(boardApprovalGate(db, { holdKinds: () => ["card.complete"] }));
  } finally {
    db.close?.();
  }
}

type BoardCmd = Parameters<typeof run_board>[0];

/** Runs one board command and returns what it printed. */
async function board(cmd: BoardCmd): Promise<string> {
  const printed: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    printed.push(String(chunk));
    return true;
  });
  try {
    await run_board(cmd);
  } finally {
    spy.mockRestore();
  }
  return printed.join("");
}

const holds = (configPath: string, over: { all?: boolean; json?: boolean } = {}) =>
  board({ kind: "board", sub: "holds", all: false, configPath, ...over });

const decisions = (configPath: string, over: { json?: boolean } = {}) =>
  board({ kind: "board", sub: "decisions", configPath, ...over });

describe("reliquary-tc board", () => {
  it("lists no holds, and decides nothing, before auth.db exists", async () => {
    const d = deployment();
    expect(await holds(d.configPath)).toBe("no held board writes\n");
    expect(await holds(d.configPath, { json: true })).toBe("[]\n");
    const unknown = `sha256:${"0".repeat(64)}`;
    await expect(
      board({ kind: "board", sub: "approve", ref: unknown, configPath: d.configPath }),
    ).rejects.toThrow(/no held board write/);
  });

  it("lists no holds on an auth.db from before the board_holds table", async () => {
    const d = deployment();
    const db = await openDatabase(join(d.cacheDir, "auth.db"));
    db.exec("CREATE TABLE unrelated (x INTEGER)");
    db.close?.();
    expect(await holds(d.configPath)).toBe("no held board writes\n");
  });

  it("lists a held write, approves it, and the identical retry commits", async () => {
    const d = deployment();
    const ref = boardEnvelopeRef(envelope);
    await withGate(d.cacheDir, (gate) => expect(gate(envelope)).toEqual({ approval: "hold", ref }));

    const listed = await holds(d.configPath);
    expect(listed).toContain(ref);
    expect(listed).toContain("card.complete from alice (m1)");
    expect(listed).toContain("pending");
    const json = JSON.parse(await holds(d.configPath, { json: true })) as { ref: string }[];
    expect(json.map((h) => h.ref)).toEqual([ref]);

    expect(await board({ kind: "board", sub: "approve", ref, configPath: d.configPath })).toContain(
      `approved ${ref}`,
    );
    // Decided, it still counts toward the sender's limit, so it stays listed until the retry.
    expect(await holds(d.configPath)).toMatch(/ {2}approved \S+Z, waits for a retry until \S+Z\n/);
    await expect(
      board({ kind: "board", sub: "deny", ref, configPath: d.configPath }),
    ).rejects.toThrow(/already decided/);

    await withGate(d.cacheDir, (gate) => expect(gate(envelope)).toEqual({ approval: "allow" }));
    expect(await holds(d.configPath)).toBe("no held board writes\n");
    expect(await holds(d.configPath, { all: true })).toContain(", used ");
  });

  it("denies a held write, and the identical retry is refused", async () => {
    const d = deployment();
    const ref = boardEnvelopeRef(envelope);
    await withGate(d.cacheDir, (gate) => gate(envelope));
    expect(await board({ kind: "board", sub: "deny", ref, configPath: d.configPath })).toContain(
      `denied ${ref}`,
    );
    await withGate(d.cacheDir, (gate) => expect(gate(envelope)).toEqual({ approval: "deny" }));
  });

  it("records each decision and its use, and an audit event with the reference and board", async () => {
    const d = deployment();
    const ref = boardEnvelopeRef(envelope);
    expect(await decisions(d.configPath)).toBe("no decisions on held board writes\n");
    await withGate(d.cacheDir, (gate) => gate(envelope));
    await board({ kind: "board", sub: "approve", ref, configPath: d.configPath });
    expect(await decisions(d.configPath)).toContain("not used");
    await withGate(d.cacheDir, (gate) => {
      expect(gate(envelope)).toEqual({ approval: "allow" });
      expect(gate(envelope)).toEqual({ approval: "hold", ref });
    });
    await board({ kind: "board", sub: "deny", ref, configPath: d.configPath });

    const who = expect.stringMatching(/^operator( \(uid \d+\))?$/);
    const listed = await decisions(d.configPath);
    expect(listed).toContain(`${ref}\n  board ${envelope.board}  card.complete from alice`);
    expect(listed).toMatch(/ by operator( \(uid \d+\))? \(cli\), /);
    expect(listed).toMatch(/, used \d{4}-/);
    expect(JSON.parse(await decisions(d.configPath, { json: true }))).toMatchObject([
      { ref, board: envelope.board, decision: "allow", by: who, how: "cli" },
      { ref, board: envelope.board, decision: "deny", by: who, how: "cli", usedAt: null },
    ]);

    const cache = await openDatabase(join(d.cacheDir, "cache.db"));
    try {
      expect(
        cache.prepare("SELECT event_type, caller, args_hash, error_code FROM event_log").all(),
      ).toEqual([
        {
          event_type: "board_hold_approved",
          caller: who,
          args_hash: ref,
          error_code: envelope.board,
        },
        {
          event_type: "board_hold_denied",
          caller: who,
          args_hash: ref,
          error_code: envelope.board,
        },
      ]);
    } finally {
      cache.close?.();
    }
  });

  it("records the user id with the account name, also when the account has no name", async () => {
    const d = deployment();
    const geteuid = Object.getOwnPropertyDescriptor(process, "geteuid");
    const asAccount = async (uid: number, message_id: string) => {
      Object.defineProperty(process, "geteuid", { configurable: true, value: () => uid });
      const stored = { ...envelope, message_id };
      await withGate(d.cacheDir, (gate) => gate(stored));
      const ref = boardEnvelopeRef(stored);
      await board({ kind: "board", sub: "deny", ref, configPath: d.configPath });
    };
    try {
      await asAccount(1000, "m1");
      vi.mocked(userInfo).mockImplementation(() => {
        throw new Error("uv_os_get_passwd returned ENOENT");
      });
      await asAccount(1001, "m2");
      await asAccount(1002, "m3");
    } finally {
      vi.mocked(userInfo).mockReset();
      if (geteuid) Object.defineProperty(process, "geteuid", geteuid);
      else Reflect.deleteProperty(process, "geteuid");
    }
    const by = (JSON.parse(await decisions(d.configPath, { json: true })) as { by: string }[]).map(
      (row) => row.by,
    );
    expect(by).toEqual(["operator (uid 1000)", "unknown (uid 1001)", "unknown (uid 1002)"]);
  });

  it("shows how many writes wait from each sender", async () => {
    const d = deployment();
    await withGate(d.cacheDir, (gate) => {
      gate(envelope);
      gate({ ...envelope, message_id: "m2" });
      gate({ ...envelope, sender: "carol" });
    });
    const listed = await holds(d.configPath);
    expect(listed).toContain(`waiting: 2 from alice on board ${envelope.board}\n`);
    expect(listed).toContain(`waiting: 1 from carol on board ${envelope.board}\n`);

    const ref = boardEnvelopeRef(envelope);
    await board({ kind: "board", sub: "deny", ref, configPath: d.configPath });
    expect(await holds(d.configPath)).toContain(
      `waiting: 2 from alice on board ${envelope.board}, 1 of them decided\n`,
    );
  });

  it("says that a decision expired unused, while the write waits for a new one and after", async () => {
    const d = deployment();
    const ref = boardEnvelopeRef(envelope);
    await withGate(d.cacheDir, (gate) => {
      gate(envelope);
      gate({ ...envelope, message_id: "undecided" });
    });
    await board({ kind: "board", sub: "approve", ref, configPath: d.configPath });
    const decided = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now: decided + BOARD_DECISION_TTL_MS });
    try {
      expect(await holds(d.configPath)).toMatch(
        / {2}pending again: approved \S+Z, expired unused\n/,
      );
      vi.setSystemTime(decided + BOARD_HOLD_TTL_MS);
      const all = await holds(d.configPath, { all: true });
      expect(all).toMatch(/\(m1\) .+Z {2}approved \S+Z, expired unused\n/);
      expect(all).toMatch(/\(undecided\) .+Z {2}expired\n/);
    } finally {
      vi.useRealTimers();
    }
  });
});
