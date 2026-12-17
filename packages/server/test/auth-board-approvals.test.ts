// The approval gate for coordination board writes. A board kind the gate is told to hold is refused
// with `approval_pending` until a human decides in Reliquary; the sender then retries the identical
// envelope, and the retry commits (approved) or is refused (denied). The agent has no way to decide:
// the gate only reads and consumes decisions, and the only writer of one is the operator's shell.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  boardApprovalGate,
  boardEnvelopeRef,
  decideBoardHold,
  listBoardHolds,
} from "../src/auth/board-approvals";
import { parseCliArgs } from "../src/cli/args";
import { provisionAuthDb } from "../src/db/provision";
import { canonicalJson } from "../src/hash";
import { openMemoryDb } from "./helpers";

const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const BOARD = "01JF0000000000000000000000";

function fixture(holdKinds: readonly string[] = ["card.complete"]) {
  const db = openMemoryDb();
  provisionAuthDb(db);
  const clock = { t: T0 };
  const gate = boardApprovalGate(db, { holdKinds: () => holdKinds, now: () => clock.t });
  return { db, clock, gate };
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
    decideBoardHold(f.db, ref, "allow", { by: "cli", now: () => T0 + 1000 });
    expect(f.gate(envelope())).toEqual({ approval: "allow" });
    // Single-use: the decision was consumed by the retry it answered.
    expect(f.gate(envelope())).toEqual({ approval: "hold", ref });
  });

  it("refuses the retry once denied, and holds it again after that", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "deny", { by: "cli", now: () => T0 + 1000 });
    expect(f.gate(envelope())).toEqual({ approval: "deny" });
    expect(f.gate(envelope())).toEqual({ approval: "hold", ref });
  });

  it("holds a changed envelope again: an approval covers exactly the bytes it was given", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "cli", now: () => T0 });
    const changed = envelope({ payload: { card_id: "T", note: "done, and more" } });
    expect(f.gate(changed)).toEqual({ approval: "hold", ref: boardEnvelopeRef(changed) });
    expect(f.gate(envelope())).toEqual({ approval: "allow" });
  });

  it("holds the retry again when the decision is more than 24 hours old", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "cli", now: () => T0 });
    f.clock.t = T0 + DAY + 1;
    expect(f.gate(envelope())).toEqual({ approval: "hold", ref });
    expect(listBoardHolds(f.db).map((h) => [h.ref, h.decision, h.heldAt])).toEqual([
      [ref, null, T0 + DAY + 1],
    ]);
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
    decideBoardHold(db, ref, "allow", { by: "cli", now: () => T0 });
    // Live when the call starts; expired by the time the lock is held.
    clock.t = T0 + DAY - 1000;
    clock.wait = 2000;
    expect(gate(envelope())).toEqual({ approval: "hold", ref });
  });

  it("keeps a pending hold past retention; prunes only old decided ones", () => {
    const f = fixture();
    const { ref: pending } = f.gate(envelope()) as { ref: string };
    const { ref: decided } = f.gate(envelope({ message_id: "m2" })) as { ref: string };
    decideBoardHold(f.db, decided, "deny", { by: "cli", now: () => T0 });
    f.clock.t = T0 + 31 * DAY;
    f.gate(envelope({ message_id: "m3" }));
    const refs = listBoardHolds(f.db, { all: true }).map((h) => h.ref);
    expect(refs).toContain(pending);
    expect(refs).not.toContain(decided);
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
      decideBoardHold(f.db, `sha256:${"0".repeat(64)}`, "allow", { by: "cli", now: () => T0 }),
    ).toThrow(/no held board write/);
  });

  it("refuses a hold that is already decided", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "deny", { by: "cli", now: () => T0 });
    expect(() => decideBoardHold(f.db, ref, "allow", { by: "cli", now: () => T0 })).toThrow(
      /already decided/,
    );
  });

  it("decides again once a decision expired unused, and lists it as pending", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "cli", now: () => T0 });
    const later = T0 + DAY + 1;
    expect(listBoardHolds(f.db, { now: later }).map((h) => h.ref)).toEqual([ref]);
    expect(listBoardHolds(f.db, { now: T0 + 1 })).toEqual([]);
    decideBoardHold(f.db, ref, "deny", { by: "cli", now: () => later });
    f.clock.t = later + 1;
    expect(f.gate(envelope())).toEqual({ approval: "deny" });
  });

  it("reads its clock once the write lock is held", () => {
    const f = fixture();
    const { ref } = f.gate(envelope()) as { ref: string };
    decideBoardHold(f.db, ref, "allow", { by: "cli", now: () => T0 });
    // Before the lock the first decision is still live; once held, it has expired.
    const decided = decideBoardHold(f.db, ref, "deny", {
      by: "cli",
      now: () => (f.db.isTransaction ? T0 + DAY + 1000 : T0 + DAY - 1000),
    });
    expect([decided.decision, decided.decidedAt]).toEqual(["deny", T0 + DAY + 1000]);
  });

  it("refuses a malformed reference", () => {
    const f = fixture();
    expect(() => decideBoardHold(f.db, "m1", "allow", { by: "cli", now: () => T0 })).toThrow(
      /not an envelope hash/,
    );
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

  it("refuses an unknown subcommand or a missing reference", () => {
    expect(parseCliArgs(["board", "merge"])).toMatchObject({ kind: "error" });
    expect(parseCliArgs(["board", "approve"])).toMatchObject({ kind: "error" });
    expect(parseCliArgs(["board", "approve", ref, ref])).toMatchObject({ kind: "error" });
  });
});

describe("listBoardHolds", () => {
  it("lists none on an auth.db that predates the board_holds table", () => {
    expect(listBoardHolds(openMemoryDb())).toEqual([]);
  });
});
