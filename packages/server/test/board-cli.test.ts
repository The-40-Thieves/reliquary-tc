// `reliquary-tc board holds|approve|deny` end to end against a real deployment directory: the
// operator lists held board writes, decides one, and the board's next identical retry gets it.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

let out = "";
beforeEach(() => {
  out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((c) => {
    out += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => vi.restoreAllMocks());

const holds = async (configPath: string, over: { all?: boolean; json?: boolean } = {}) => {
  out = "";
  await run_board({ kind: "board", sub: "holds", all: false, configPath, ...over });
  return out;
};

describe("reliquary-tc board", () => {
  it("lists no holds, and decides nothing, before auth.db exists", async () => {
    const d = deployment();
    expect(await holds(d.configPath)).toBe("no held board writes\n");
    expect(await holds(d.configPath, { json: true })).toBe("[]\n");
    await expect(
      run_board({
        kind: "board",
        sub: "approve",
        ref: `sha256:${"0".repeat(64)}`,
        configPath: d.configPath,
      }),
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

    out = "";
    await run_board({ kind: "board", sub: "approve", ref, configPath: d.configPath });
    expect(out).toContain(`approved ${ref}`);
    expect(await holds(d.configPath)).toBe("no held board writes\n");
    expect(await holds(d.configPath, { all: true })).toContain("approved");
    await expect(
      run_board({ kind: "board", sub: "deny", ref, configPath: d.configPath }),
    ).rejects.toThrow(/already decided/);

    await withGate(d.cacheDir, (gate) => expect(gate(envelope)).toEqual({ approval: "allow" }));
    expect(await holds(d.configPath, { all: true })).toContain(", used ");
  });

  it("denies a held write, and the identical retry is refused", async () => {
    const d = deployment();
    const ref = boardEnvelopeRef(envelope);
    await withGate(d.cacheDir, (gate) => gate(envelope));
    out = "";
    await run_board({ kind: "board", sub: "deny", ref, configPath: d.configPath });
    expect(out).toContain(`denied ${ref}`);
    await withGate(d.cacheDir, (gate) => expect(gate(envelope)).toEqual({ approval: "deny" }));
  });
});
