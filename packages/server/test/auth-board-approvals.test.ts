// The approval gate for coordination board writes. A board kind the gate is told to hold is refused
// with `approval_pending` until a human decides in Reliquary; the sender then retries the identical
// envelope, and the retry commits (approved) or is refused (denied). The agent has no way to decide:
// the gate only reads and consumes decisions, and the only writer of one is the operator's shell.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  boardApprovalGate,
  boardEnvelopeRef,
  countBoardHolds,
  decideBoardHold,
  listBoardDecisions,
  listBoardHolds,
  MAX_HELD_BYTES,
  MAX_OPEN_HOLDS,
  openBoardHold,
} from "../src/auth/board-approvals";
import { parseCliArgs } from "../src/cli/args";
import { runMigrations } from "../src/db/migrate";
import { AUTH_MIGRATIONS, provisionAuthDb } from "../src/db/provision";
import { canonicalJson } from "../src/hash";
import { openMemoryDb } from "./helpers";

const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const BOARD = "01JF0000000000000000000000";

function fixture(holdKinds: readonly string[] = ["card.complete"]) {
  const db = openMemoryDb();
  provisionAuthDb(db);
  const clock = { t: T0 };
  const warnings: string[] = [];
  const gate = boardApprovalGate(db, {
    holdKinds: () => holdKinds,
    now: () => clock.t,
    warn: (line) => warnings.push(line),
  });
  return { db, clock, gate, warnings };
}

const envelope = (over: Record<string, unknown> = {}) => ({
  board: BOARD,
  sender: "alice",
  recipient: "bob",
  message_id: "m1",
  kind: "card.complete",
  payload: { card_id: "T", note: "done" },
  ...over,
});

describe("boardEnvelopeRef", () => {
  it("is H(stored envelope): sha256 over the RFC 8785 bytes", () => {
    const canonical =
      '{"board":"01JF0000000000000000000000","kind":"card.complete","message_id":"m1",' +
      '"payload":{"card_id":"T","note":"done"},"recipient":"bob","sender":"alice"}';
    const expected = `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
    expect(boardEnvelopeRef(envelope())).toBe(expected);
  });
});

describe("boardApprovalGate", () => {
  it("allows a kind it is not told to hold, and records nothing", () => {
    const f = fixture(["card.complete"]);
    expect(f.gate(envelope({ kind: "message" }))).toEqual({ approval: "allow" });
    expect(listBoardHolds(f.db, { all: true })).toEqual([]);
  });

  it("denies a stored value with no string kind (fail closed)", () => {
    const f = fixture();
    expect(f.gate({ board: BOARD })).toEqual({ approval: "deny" });
    expect(f.gate(null)).toEqual({ approval: "deny" });
  });

  it("holds a listed kind with the envelope hash as its reference, and keeps holding it", () => {
    const f = fixture();
    const ref = boardEnvelopeRef(envelope());
    expect(f.gate(envelope())).toEqual({ approval: "hold", ref });
    f.clock.t += 60_000;
    expect(f.gate(envelope())).toEqual({ approval: "hold", ref });
    expect(listBoardHolds(f.db)).toEqual([
      {
        ref,
        board: BOARD,
        sender: "alice",
        messageId: "m1",
        kind: "card.complete",
        heldAt: T0,
        decision: null,
        decidedAt: null,
        decidedBy: null,
        consumedAt: null,
        envelope: canonicalJson(envelope()),
      },
    ]);
  });

  it("commits the identical retry once approved, and only once", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "cli", how: "cli", now: () => T0 + 1000 });
    expect(f.gate(envelope())).toEqual({ approval: "allow" });
    // Single-use: the decision was consumed by the retry it answered.
    expect(f.gate(envelope())).toEqual({ approval: "hold", ref });
  });

  it("refuses the retry once denied, and holds it again after that", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "deny", { by: "cli", how: "cli", now: () => T0 + 1000 });
    expect(f.gate(envelope())).toEqual({ approval: "deny" });
    expect(f.gate(envelope())).toEqual({ approval: "hold", ref });
  });

  it("holds a changed envelope again: an approval covers exactly the bytes it was given", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "cli", how: "cli", now: () => T0 });
    const changed = envelope({ payload: { card_id: "T", note: "done, and more" } });
    expect(f.gate(changed)).toEqual({ approval: "hold", ref: boardEnvelopeRef(changed) });
    expect(f.gate(envelope())).toEqual({ approval: "allow" });
  });

  it("holds the retry again when the decision is more than 24 hours old", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "cli", how: "cli", now: () => T0 });
    f.clock.t = T0 + DAY + 1;
    expect(f.gate(envelope())).toEqual({ approval: "hold", ref });
    expect(listBoardHolds(f.db, { now: f.clock.t }).map((h) => h.ref)).toEqual([ref]);
  });

  it("stores the held envelope's canonical bytes, which hash to its reference", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    const [hold] = listBoardHolds(f.db);
    expect(hold?.envelope).toBe(canonicalJson(envelope()));
    expect(
      `sha256:${createHash("sha256")
        .update(hold?.envelope ?? "", "utf8")
        .digest("hex")}`,
    ).toBe(ref);
  });

  it("checks expiry at the time the write lock is held, not before waiting for it", () => {
    const db = openMemoryDb();
    provisionAuthDb(db);
    // `wait` is how long the gate waited for the write lock: the clock reads `t` outside the
    // transaction and `t + wait` inside it.
    const clock = { t: T0, wait: 0 };
    const gate = boardApprovalGate(db, {
      holdKinds: () => ["card.complete"],
      now: () => (db.isTransaction ? clock.t + clock.wait : clock.t),
    });
    const { ref } = gate(envelope()) as { ref: string };
    decideBoardHold(db, ref, "allow", { by: "cli", how: "cli", now: () => T0 });
    // Live when the call starts; expired by the time the lock is held.
    clock.t = T0 + DAY - 1000;
    clock.wait = 2000;
    expect(gate(envelope())).toEqual({ approval: "hold", ref });
  });

  it("keeps undecided holds and decisions for 30 days, then drops both", () => {
    const f = fixture();
    const { ref: pending } = f.gate(envelope()) as { ref: string };
    const { ref: decided } = f.gate(envelope({ message_id: "m2" })) as { ref: string };
    decideBoardHold(f.db, decided, "deny", { by: "cli", how: "cli", now: () => T0 });
    const recorded = () => listBoardHolds(f.db, { all: true }).map((h) => h.ref);
    f.clock.t = T0 + 30 * DAY - 1;
    f.gate(envelope({ message_id: "m3" }));
    expect(recorded()).toEqual(expect.arrayContaining([pending, decided]));
    f.clock.t = T0 + 30 * DAY + 1;
    f.gate(envelope({ message_id: "m4" }));
    expect(recorded()).not.toContain(pending);
    expect(recorded()).not.toContain(decided);
  });

  it("asks the board which kinds it holds", () => {
    const db = openMemoryDb();
    provisionAuthDb(db);
    const gate = boardApprovalGate(db, {
      holdKinds: (board) => (board === BOARD ? ["message"] : []),
      now: () => T0,
    });
    expect(gate(envelope({ kind: "message" }))).toMatchObject({ approval: "hold" });
    expect(gate(envelope({ kind: "message", board: "01JF0000000000000000000009" }))).toEqual({
      approval: "allow",
    });
  });
});

describe("decideBoardHold", () => {
  it("refuses a reference that names no hold", () => {
    const f = fixture();
    expect(() =>
      decideBoardHold(f.db, `sha256:${"0".repeat(64)}`, "allow", {
        by: "cli",
        how: "cli",
        now: () => T0,
      }),
    ).toThrow(/no held board write/);
  });

  it("refuses a hold that is already decided", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "deny", { by: "cli", how: "cli", now: () => T0 });
    expect(() =>
      decideBoardHold(f.db, ref, "allow", { by: "cli", how: "cli", now: () => T0 }),
    ).toThrow(/already decided/);
  });

  it("decides again once a decision expired unused, and lists it all the time", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "cli", how: "cli", now: () => T0 });
    const later = T0 + DAY + 1;
    expect(listBoardHolds(f.db, { now: later }).map((h) => h.ref)).toEqual([ref]);
    expect(listBoardHolds(f.db, { now: T0 + 1 }).map((h) => h.decision)).toEqual(["allow"]);
    expect(openBoardHold(f.db, ref, T0 + 1)).toBeUndefined();
    expect(openBoardHold(f.db, ref, later)?.ref).toBe(ref);
    decideBoardHold(f.db, ref, "deny", { by: "cli", how: "cli", now: () => later });
    f.clock.t = later + 1;
    expect(f.gate(envelope())).toEqual({ approval: "deny" });
  });

  it("reads its clock once the write lock is held", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "cli", how: "cli", now: () => T0 });
    // Before the lock the first decision is still live; once held, it has expired.
    const decided = decideBoardHold(f.db, ref, "deny", {
      by: "cli",
      how: "cli",
      now: () => (f.db.isTransaction ? T0 + DAY + 1000 : T0 + DAY - 1000),
    });
    expect([decided.decision, decided.decidedAt]).toEqual(["deny", T0 + DAY + 1000]);
  });

  it("drops expired holds also when the decision is refused or cannot be written", () => {
    const f = fixture();
    const recorded = () => listBoardHolds(f.db, { all: true }).map((h) => h.ref);
    const decide = (ref: string) => () =>
      decideBoardHold(f.db, ref, "allow", { by: "cli", how: "cli", now: () => f.clock.t });
    const hold = (message_id: string) => (f.gate(envelope({ message_id })) as { ref: string }).ref;

    const old = hold("old");
    f.clock.t += 30 * DAY;
    expect(recorded()).toEqual([old]);
    expect(decide(old)).toThrow(/no held board write/);
    expect(recorded()).toEqual([]);

    hold("older");
    f.clock.t += DAY;
    const kept = hold("kept");
    f.clock.t += 29 * DAY;
    f.db.exec(`CREATE TRIGGER no_record BEFORE INSERT ON board_decisions
      BEGIN SELECT RAISE(ABORT, 'the record cannot be written'); END`);
    expect(decide(kept)).toThrow(/cannot be written/);
    // The clean-up stays; the decision without its record does not.
    expect(recorded()).toEqual([kept]);
    expect(openBoardHold(f.db, kept, f.clock.t)?.decision).toBeNull();
  });

  it("refuses a malformed reference", () => {
    const f = fixture();
    expect(() =>
      decideBoardHold(f.db, "m1", "allow", { by: "cli", how: "cli", now: () => T0 }),
    ).toThrow(/not an envelope hash/);
  });
});

describe("limits on held writes", () => {
  /** Holds `n` writes from `sender`, one millisecond apart. */
  function fill(f: ReturnType<typeof fixture>, n: number, over: Record<string, unknown> = {}) {
    return Array.from({ length: n }, (_, i) => {
      f.clock.t++;
      const answer = f.gate(envelope({ message_id: `fill-${i}`, ...over }));
      expect(answer.approval).toBe("hold");
      return (answer as { ref: string }).ref;
    });
  }

  it("refuses a further write once a sender has the most open holds on a board", () => {
    const f = fixture();
    const [first] = fill(f, MAX_OPEN_HOLDS) as [string];
    const next = envelope({ message_id: "next" });
    expect(f.gate(next)).toEqual({
      approval: "deny",
      reason: expect.stringContaining(`${MAX_OPEN_HOLDS} writes`),
    });
    expect(listBoardHolds(f.db, { all: true })).toHaveLength(MAX_OPEN_HOLDS);
    // A write already held keeps its hold.
    expect(f.gate(envelope({ message_id: "fill-0" }))).toEqual({ approval: "hold", ref: first });
    // A decided write keeps its place until a retry uses the decision: unused, it waits again.
    decideBoardHold(f.db, first, "deny", { by: "cli", how: "cli", now: () => f.clock.t });
    expect(f.gate(next)).toMatchObject({ approval: "deny" });
    expect(f.gate(envelope({ message_id: "fill-0" }))).toEqual({ approval: "deny" });
    expect(f.gate(next)).toMatchObject({ approval: "hold" });
  });

  it("counts each sender and each board on its own", () => {
    const f = fixture();
    fill(f, MAX_OPEN_HOLDS);
    expect(f.gate(envelope({ sender: "carol" }))).toMatchObject({ approval: "hold" });
    const other = "01JF0000000000000000000009";
    expect(f.gate(envelope({ board: other }))).toMatchObject({ approval: "hold" });
    expect(countBoardHolds(f.db, f.clock.t)).toEqual([
      { board: BOARD, sender: "alice", held: MAX_OPEN_HOLDS, decided: 0 },
      { board: BOARD, sender: "carol", held: 1, decided: 0 },
      { board: other, sender: "alice", held: 1, decided: 0 },
    ]);
  });

  it("lists and counts every hold that fills the limit, decided ones until their retry", () => {
    const f = fixture();
    const refs = fill(f, MAX_OPEN_HOLDS);
    const [first, second] = refs as [string, string];
    const at = f.clock.t;
    decideBoardHold(f.db, first, "allow", { by: "cli", how: "cli", now: () => at });
    decideBoardHold(f.db, second, "deny", { by: "cli", how: "cli", now: () => at });
    const shown = (now: number) => [
      listBoardHolds(f.db, { now }).map((h) => h.ref),
      countBoardHolds(f.db, now),
    ];
    const alice = { board: BOARD, sender: "alice" };
    // The gate refuses a further write because of exactly these.
    expect(f.gate(envelope({ message_id: "over" }))).toMatchObject({ approval: "deny" });
    expect(shown(at)).toEqual([refs, [{ ...alice, held: MAX_OPEN_HOLDS, decided: 2 }]]);
    // An expired decision leaves the hold in its place, to be decided again.
    expect(shown(at + DAY)).toEqual([refs, [{ ...alice, held: MAX_OPEN_HOLDS, decided: 0 }]]);
    // A retry that uses the decision makes room, and takes the hold off the list.
    expect(f.gate(envelope({ message_id: "fill-0" }))).toEqual({ approval: "allow" });
    expect(shown(at)).toEqual([
      refs.slice(1),
      [{ ...alice, held: MAX_OPEN_HOLDS - 1, decided: 1 }],
    ]);
    expect(f.gate(envelope({ message_id: "over" }))).toMatchObject({ approval: "hold" });
  });

  it("applies the limit to a write that would be held again after its decision was used", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "cli", how: "cli", now: () => T0 });
    fill(f, MAX_OPEN_HOLDS - 1);
    // The decision still answers its one retry.
    expect(f.gate(envelope())).toEqual({ approval: "allow" });
    expect(f.gate(envelope({ message_id: "last" }))).toMatchObject({ approval: "hold" });
    expect(f.gate(envelope())).toMatchObject({ approval: "deny" });
    // The refused retry removed nothing.
    expect(listBoardHolds(f.db, { all: true })).toHaveLength(MAX_OPEN_HOLDS + 1);
  });

  it("keeps a hold whose decision expired unused, and never has more than the limit waiting", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "cli", how: "cli", now: () => T0 });
    fill(f, MAX_OPEN_HOLDS - 1);
    expect(f.gate(envelope({ message_id: "over" }))).toMatchObject({ approval: "deny" });
    f.clock.t = T0 + DAY + 1;
    expect(countBoardHolds(f.db, f.clock.t)[0]?.held).toBe(MAX_OPEN_HOLDS);
    expect(f.gate(envelope())).toEqual({ approval: "hold", ref });
    expect(countBoardHolds(f.db, f.clock.t)[0]?.held).toBe(MAX_OPEN_HOLDS);
    decideBoardHold(f.db, ref, "allow", { by: "cli", how: "cli", now: () => f.clock.t });
    expect(f.gate(envelope())).toEqual({ approval: "allow" });
  });

  it("does not move a hold in the list when it is sent again after its decision expired", () => {
    const f = fixture();
    const [first, second] = fill(f, 2) as [string, string];
    decideBoardHold(f.db, first, "allow", { by: "cli", how: "cli", now: () => f.clock.t });
    f.clock.t += DAY + 1;
    const listed = () => listBoardHolds(f.db, { now: f.clock.t }).map((h) => h.ref);
    expect(listed()).toEqual([first, second]);
    expect(f.gate(envelope({ message_id: "fill-0" }))).toEqual({ approval: "hold", ref: first });
    expect(listed()).toEqual([first, second]);
  });

  it("keeps a hold decidable when its decision expires after the write's own 30 days", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "cli", how: "cli", now: () => T0 + 29.5 * DAY });
    f.clock.t = T0 + 31 * DAY;
    expect(f.gate(envelope())).toEqual({ approval: "hold", ref });
    // The same hold, not a new one with the same reference.
    expect(openBoardHold(f.db, ref, f.clock.t)).toMatchObject({ ref, heldAt: T0 });
  });

  const about = (sender: string) => `"card.complete" write from "${sender}" on board "${BOARD}"`;
  const large = (over: Record<string, unknown> = {}) =>
    envelope({ payload: { note: "x".repeat(MAX_HELD_BYTES) }, ...over });

  it("logs a write a limit refuses, and not a denied one", () => {
    const f = fixture();
    const [first] = fill(f, MAX_OPEN_HOLDS) as [string];
    decideBoardHold(f.db, first, "deny", { by: "cli", how: "cli", now: () => f.clock.t });
    expect(f.gate(envelope({ message_id: "fill-0" }))).toEqual({ approval: "deny" });
    fill(f, 1, { message_id: "last" });
    expect(f.warnings).toEqual([]);
    f.gate(envelope({ message_id: "over" }));
    f.gate(large({ sender: "carol" }));
    expect(f.warnings).toEqual([
      expect.stringContaining(about("alice")),
      expect.stringContaining(about("carol")),
    ]);
    expect(f.warnings[0]).toContain(`${MAX_OPEN_HOLDS} writes`);
    expect(f.warnings[1]).toContain(`${MAX_HELD_BYTES} bytes`);
  });

  it("logs the same refusal at most once an hour", () => {
    const f = fixture();
    for (let i = 0; i < 5; i++) f.gate(large({ message_id: `m${i}` }));
    expect(f.warnings).toHaveLength(1);
    f.gate(large({ sender: "carol" }));
    expect(f.warnings).toHaveLength(2);
    f.clock.t += 60 * 60 * 1000;
    f.gate(large());
    f.gate(large());
    expect(f.warnings).toHaveLength(3);
  });

  it("logs a bounded number of different refusals in an hour", () => {
    const f = fixture();
    for (let i = 0; i < 150; i++) f.gate(large({ sender: `s${i}` }));
    expect(f.warnings).toHaveLength(100);
    f.clock.t += 60 * 60 * 1000;
    f.gate(large({ sender: "s149" }));
    expect(f.warnings).toHaveLength(101);
  });

  it("logs a refusal as one short line, whatever the envelope's values contain", () => {
    const f = fixture();
    f.gate(large({ sender: 'a"\n[boards] b\u0085\u2028\u202e', board: "b".repeat(5000) }));
    expect(f.warnings).toHaveLength(1);
    expect(f.warnings[0]).toContain('from "a\\"\\n[boards] b\\u0085\\u2028\\u202e" on board');
    expect(f.warnings[0]).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    expect(f.warnings[0]?.length).toBeLessThan(600);
  });

  it("deletes expired holds whenever the gate or a decision runs, not only for a new hold", () => {
    const f = fixture();
    const recorded = () => listBoardHolds(f.db, { all: true }).map((h) => h.ref);
    const { ref: old } = f.gate(envelope({ message_id: "old" })) as { ref: string };
    f.clock.t = T0 + 20 * DAY;
    const { ref: kept } = f.gate(envelope()) as { ref: string };
    f.clock.t = T0 + 30 * DAY;
    expect(recorded()).toEqual([old, kept]);
    expect(f.gate(envelope())).toEqual({ approval: "hold", ref: kept }); // a retry
    expect(recorded()).toEqual([kept]);
    f.clock.t = T0 + 50 * DAY;
    expect(f.gate(large())).toMatchObject({ approval: "deny" }); // a refusal
    expect(recorded()).toEqual([]);

    const { ref: older } = f.gate(envelope()) as { ref: string };
    f.clock.t += DAY;
    const { ref: newer } = f.gate(envelope({ message_id: "m2" })) as { ref: string };
    f.clock.t += 29 * DAY;
    expect(recorded()).toEqual([older, newer]);
    decideBoardHold(f.db, newer, "deny", { by: "cli", how: "cli", now: () => f.clock.t });
    expect(recorded()).toEqual([newer]);
  });

  it("stores the missing envelope of an older hold on a retry only up to the size limit", () => {
    const f = fixture();
    const add = f.db.prepare(
      `INSERT INTO board_holds (ref, board, sender, message_id, kind, held_at)
       VALUES (?, ?, 'alice', 'm1', 'card.complete', ?)`,
    );
    for (const [stored, bytes] of [
      [envelope(), canonicalJson(envelope())],
      [large(), null],
    ] as const) {
      const ref = boardEnvelopeRef(stored);
      add.run(ref, BOARD, T0);
      expect(f.gate(stored)).toEqual({ approval: "hold", ref });
      expect(openBoardHold(f.db, ref, T0)?.envelope).toBe(bytes);
    }
  });

  it("makes room when undecided holds expire", () => {
    const f = fixture();
    const [first] = fill(f, MAX_OPEN_HOLDS) as [string];
    f.clock.t += 30 * DAY;
    expect(listBoardHolds(f.db, { now: f.clock.t })).toEqual([]);
    expect(countBoardHolds(f.db, f.clock.t)).toEqual([]);
    expect(() =>
      decideBoardHold(f.db, first, "allow", { by: "cli", how: "cli", now: () => f.clock.t }),
    ).toThrow(/no held board write/);
    // The sender's identical retry is a new hold.
    expect(f.gate(envelope({ message_id: "fill-0" }))).toEqual({ approval: "hold", ref: first });
    expect(listBoardHolds(f.db, { now: f.clock.t }).map((h) => [h.ref, h.heldAt])).toEqual([
      [first, f.clock.t],
    ]);
  });

  it("holds an envelope up to the size limit and refuses a larger one, storing nothing", () => {
    const f = fixture();
    const padded = (bytes: number) => {
      const empty = Buffer.byteLength(canonicalJson(envelope({ payload: { note: "" } })));
      // Two bytes per character: the limit counts bytes.
      const room = bytes - empty;
      return envelope({ payload: { note: "é".repeat(room >> 1) + "x".repeat(room % 2) } });
    };
    expect(f.gate(padded(MAX_HELD_BYTES + 1))).toEqual({
      approval: "deny",
      reason: expect.stringContaining(`${MAX_HELD_BYTES} bytes`),
    });
    expect(listBoardHolds(f.db, { all: true })).toEqual([]);
    expect(f.gate(padded(MAX_HELD_BYTES))).toMatchObject({ approval: "hold" });
  });

  it("lists open holds in pages, oldest first", () => {
    const f = fixture();
    const refs = fill(f, 3);
    // Two holds from the same millisecond: the reference orders them.
    const twins = ["t1", "t2"].map(
      (message_id) => (f.gate(envelope({ message_id })) as { ref: string }).ref,
    );
    const expected = [...refs.slice(0, 2), ...[refs[2] as string, ...twins].sort()];
    const walked: string[] = [];
    let after: { heldAt: number; ref: string } | undefined;
    for (;;) {
      const page = listBoardHolds(f.db, { now: f.clock.t, limit: 2, ...(after ? { after } : {}) });
      expect(page.length).toBeLessThanOrEqual(2);
      if (page.length === 0) break;
      walked.push(...page.map((h) => h.ref));
      after = page.at(-1);
    }
    expect(walked).toEqual(expected);
  });
});

describe("the record of decisions", () => {
  it("keeps each decision after its use and after the write is held again", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "op", how: "browser", now: () => T0 + 1 });
    f.clock.t = T0 + 2;
    expect(f.gate(envelope())).toEqual({ approval: "allow" });
    f.clock.t = T0 + 3;
    expect(f.gate(envelope())).toEqual({ approval: "hold", ref });
    decideBoardHold(f.db, ref, "deny", { by: "root", how: "cli", now: () => T0 + 4 });
    const about = { ref, board: BOARD, sender: "alice", kind: "card.complete" };
    expect(listBoardDecisions(f.db)).toEqual([
      { ...about, decision: "allow", by: "op", how: "browser", decidedAt: T0 + 1, usedAt: T0 + 2 },
      { ...about, decision: "deny", by: "root", how: "cli", decidedAt: T0 + 4, usedAt: null },
    ]);
    // The records outlive the hold itself.
    f.clock.t = T0 + 40 * DAY;
    f.gate(envelope({ message_id: "m2" }));
    expect(listBoardHolds(f.db, { all: true }).map((h) => h.ref)).not.toContain(ref);
    expect(listBoardDecisions(f.db)).toHaveLength(2);
  });

  it("records no use for a decision that expired", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "cli", how: "cli", now: () => T0 });
    f.clock.t = T0 + DAY + 1;
    expect(f.gate(envelope())).toEqual({ approval: "hold", ref });
    expect(listBoardDecisions(f.db).map((d) => d.usedAt)).toEqual([null]);
  });

  it("cannot be changed or deleted; only the time of use is filled in, once", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "cli", how: "cli", now: () => T0 });
    const refused = (sql: string) =>
      expect(() => f.db.prepare(sql).run()).toThrow(/board_decisions is append-only/);
    refused("DELETE FROM board_decisions");
    refused("UPDATE board_decisions SET decision = 'deny'");
    refused("UPDATE board_decisions SET decided_by = 'someone', used_at = 1");
    expect(f.gate(envelope())).toEqual({ approval: "allow" });
    refused("UPDATE board_decisions SET used_at = 1");
    refused("UPDATE board_decisions SET used_at = NULL");
  });
});

describe("upgrading an auth.db that already has holds", () => {
  it("keeps holds younger than 30 days and every decision, and copies the decisions into the record", () => {
    const db = openMemoryDb();
    runMigrations(
      db,
      AUTH_MIGRATIONS.filter((m) => m.version < "20261217_907"),
    );
    const insert = db.prepare(
      `INSERT INTO board_holds (ref, board, sender, message_id, kind, held_at, decision, decided_at,
         decided_by, consumed_at, envelope) VALUES (?, ?, 'alice', ?, 'card.complete', ?, ?, ?, ?, ?, ?)`,
    );
    const add = (
      id: string,
      decision: string | null,
      by: string | null,
      used: number | null,
      heldAt = T0,
    ) => {
      const stored = envelope({ message_id: id });
      const ref = boardEnvelopeRef(stored);
      const at = decision === null ? null : T0 + 1;
      insert.run(ref, BOARD, id, heldAt, decision, at, by, used, canonicalJson(stored));
      return ref;
    };
    const used = add("used", "deny", "cli", T0 + 2);
    const live = add("live", "allow", "operator-sub", null);
    const open = Array.from({ length: MAX_OPEN_HOLDS + 5 }, (_, i) =>
      add(`o${i}`, null, null, null),
    );
    const old = add("old", null, null, null, T0 - 30 * DAY);

    provisionAuthDb(db);

    const now = T0 + 10;
    // An undecided hold from more than 30 days ago is no longer offered for a decision.
    expect(
      listBoardHolds(db, { now })
        .map((h) => h.ref)
        .sort(),
    ).toEqual([live, ...open].sort());
    expect(() =>
      decideBoardHold(db, old, "allow", { by: "cli", how: "cli", now: () => now }),
    ).toThrow(/no held board write/);
    const row = (d: { ref: string; decision: string; how: string; usedAt: number | null }) => [
      d.ref,
      d.decision,
      d.how,
      d.usedAt,
    ];
    expect(listBoardDecisions(db).map(row)).toEqual(
      expect.arrayContaining([
        [used, "deny", "cli", T0 + 2],
        [live, "allow", "browser", null],
      ]),
    );
    const gate = boardApprovalGate(db, { holdKinds: () => ["card.complete"], now: () => now });
    expect(gate(envelope({ message_id: "live" }))).toEqual({ approval: "allow" });
    expect(listBoardDecisions(db).find((d) => d.ref === live)?.usedAt).toBe(now);
    // Holds over the limit stay and can be decided; new ones wait until there is room.
    expect(gate(envelope({ message_id: "o0" }))).toEqual({ approval: "hold", ref: open[0] });
    expect(gate(envelope({ message_id: "new" }))).toMatchObject({ approval: "deny" });
    decideBoardHold(db, open[0] as string, "allow", { by: "cli", how: "cli", now: () => now });
    expect(gate(envelope({ message_id: "o0" }))).toEqual({ approval: "allow" });
  });
});

describe("reliquary-tc board", () => {
  const ref = `sha256:${"a".repeat(64)}`;
  it("parses holds, approve and deny", () => {
    expect(parseCliArgs(["board", "holds"])).toEqual({ kind: "board", sub: "holds", all: false });
    expect(parseCliArgs(["board", "holds", "--all", "--json"])).toEqual({
      kind: "board",
      sub: "holds",
      all: true,
      json: true,
    });
    expect(parseCliArgs(["board", "approve", ref])).toEqual({ kind: "board", sub: "approve", ref });
    expect(parseCliArgs(["board", "deny", ref, "--config", "c.json"])).toEqual({
      kind: "board",
      sub: "deny",
      ref,
      configPath: "c.json",
    });
  });

  it("parses decisions", () => {
    expect(parseCliArgs(["board", "decisions"])).toEqual({ kind: "board", sub: "decisions" });
    expect(parseCliArgs(["board", "decisions", "c.json", "--json"])).toEqual({
      kind: "board",
      sub: "decisions",
      json: true,
      configPath: "c.json",
    });
  });

  it("refuses an unknown subcommand or a missing reference", () => {
    expect(parseCliArgs(["board", "merge"])).toMatchObject({ kind: "error" });
    expect(parseCliArgs(["board", "approve"])).toMatchObject({ kind: "error" });
    expect(parseCliArgs(["board", "approve", ref, ref])).toMatchObject({ kind: "error" });
  });
});

describe("listBoardHolds", () => {
  it("lists none on an auth.db that predates the board_holds table", () => {
    expect(listBoardHolds(openMemoryDb())).toEqual([]);
    expect(countBoardHolds(openMemoryDb(), T0)).toEqual([]);
  });
});
