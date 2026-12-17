// `reliquary-tc board holds|approve|deny` end to end against a real deployment directory: the
// operator lists held board writes, decides one, and the board's next identical retry gets it.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { boardApprovalGate, boardEnvelopeRef } from "../src/auth/board-approvals";
import { run_board } from "../src/cli/commands/board";
import { openDatabase } from "../src/db/open";
import { provisionAuthDb } from "../src/db/provision";
import { makeTempDir, rmTemp } from "./tmp";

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
    expect(await holds(d.configPath)).toBe("no held board writes\n");
    expect(await holds(d.configPath, { all: true })).toContain("approved");
    await expect(
      board({ kind: "board", sub: "deny", ref, configPath: d.configPath }),
    ).rejects.toThrow(/already decided/);

    await withGate(d.cacheDir, (gate) => expect(gate(envelope)).toEqual({ approval: "allow" }));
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
});
