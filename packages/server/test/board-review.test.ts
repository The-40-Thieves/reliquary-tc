// Held board writes decided from a browser. Only an operator whose account explicitly lists
// `admin:board` may decide, and only with a passkey; the decision lands on the same board_holds row
// the CLI decides, so the board's identical retry commits once.
import { describe, expect, it, vi } from "vitest";
import {
  boardApprovalGate,
  decideBoardHold,
  listBoardDecisions,
  listBoardHolds,
} from "../src/auth/board-approvals";
import { BoardReviewDecisions, mayDecideBoardHolds } from "../src/auth/board-review";
import { provisionAuthDb, provisionCacheDb } from "../src/db/provision";
import type { Database } from "../src/db/types";
import { openMemoryDb } from "./helpers";
import { enrolledReviewerFixture } from "./review-fixture";

const BOARD = "01JF0000000000000000000000";
const envelope = {
  board: BOARD,
  sender: "alice",
  recipient: "bob",
  message_id: "m1",
  kind: "card.complete",
  payload: { card_id: "T", note: "done" },
};

const setScopes = (db: Database, sub: string, scopes: string | null) =>
  db.prepare("UPDATE users SET scopes_allowed = ? WHERE sub = ?").run(scopes, sub);

async function fixture(scopes: string | null = "admin:board") {
  const now = Date.now();
  const oauth = openMemoryDb();
  const reviewer = await enrolledReviewerFixture(oauth, now);
  setScopes(oauth, reviewer.user.sub, scopes);
  const holds = openMemoryDb();
  provisionAuthDb(holds);
  const gate = boardApprovalGate(holds, { holdKinds: () => ["card.complete"], now: () => now });
  const { ref } = gate(envelope) as { ref: string };
  const cache = openMemoryDb();
  provisionCacheDb(cache);
  const decisions = new BoardReviewDecisions(oauth, holds, reviewer.rp, cache);
  return { ...reviewer, oauth, holds, cache, gate, ref, decisions, now };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

// Begins the passkey ceremony for `choice` and returns the authenticator's signed assertion.
async function signed(f: Fixture, choice: "approve" | "decline") {
  const options = await f.decisions.beginVerification(f.ref, f.session, choice, f.rp, () => f.now);
  if (!options) throw new Error("no ceremony");
  expect(options.userVerification).toBe("required");
  return f.authenticator.assert(options);
}

const approve = (f: Fixture, assertion: Awaited<ReturnType<typeof signed>>) =>
  f.decisions.finishApproval(f.ref, f.session, assertion, () => f.now);

describe("mayDecideBoardHolds", () => {
  it("needs admin:board listed explicitly on an enabled account", async () => {
    const f = await fixture(null);
    const sub = f.user.sub;
    expect(mayDecideBoardHolds(f.oauth, sub)).toBe(false); // unbounded is not enough
    setScopes(f.oauth, sub, "read:notes write:notes");
    expect(mayDecideBoardHolds(f.oauth, sub)).toBe(false);
    setScopes(f.oauth, sub, "read:notes admin:board");
    expect(mayDecideBoardHolds(f.oauth, sub)).toBe(true);
    f.oauth.prepare("UPDATE users SET disabled_at = 1 WHERE sub = ?").run(sub);
    expect(mayDecideBoardHolds(f.oauth, sub)).toBe(false);
    expect(mayDecideBoardHolds(f.oauth, "nobody")).toBe(false);
  });
});

describe("BoardReviewDecisions", () => {
  it("lists a held write with its envelope, and only to an admin:board operator", async () => {
    const f = await fixture();
    expect(f.decisions.waiting(f.session, f.now)?.holds.map((h) => [h.ref, h.envelope])).toEqual([
      [f.ref, expect.stringContaining('"note":"done"')],
    ]);
    expect(f.decisions.held(f.ref, f.session, f.now)?.ref).toBe(f.ref);
    setScopes(f.oauth, f.user.sub, null);
    expect(f.decisions.waiting(f.session, f.now)).toBeUndefined();
    expect(f.decisions.held(f.ref, f.session, f.now)).toBeUndefined();
  });

  it("approves with a passkey, and the identical retry commits once", async () => {
    const f = await fixture();
    const assertion = await signed(f, "approve");
    expect(await approve(f, assertion)).toBe(true);
    const [hold] = listBoardHolds(f.holds, { all: true });
    expect([hold?.decision, hold?.decidedBy]).toEqual(["allow", f.user.sub]);
    expect(f.gate(envelope)).toEqual({ approval: "allow" });
    expect(f.gate(envelope)).toEqual({ approval: "hold", ref: f.ref });
    // The same assertion cannot decide again.
    expect(await approve(f, assertion)).toBe(false);
  });

  it("declines with a passkey, and the identical retry is refused", async () => {
    const f = await fixture();
    const assertion = await signed(f, "decline");
    expect(await f.decisions.finishDecline(f.ref, f.session, assertion, () => f.now)).toBe(true);
    expect(f.gate(envelope)).toEqual({ approval: "deny" });
  });

  it("records who decided, and an audit event naming the reference and the board", async () => {
    const f = await fixture();
    const events = () =>
      f.cache
        .prepare("SELECT event_type, caller, args_hash, error_code, status FROM event_log")
        .all();
    expect(await approve(f, await signed(f, "decline"))).toBe(false);
    expect(events()).toEqual([]);
    expect(await approve(f, await signed(f, "approve"))).toBe(true);
    expect(events()).toEqual([
      {
        event_type: "board_hold_approved",
        caller: f.user.sub,
        args_hash: f.ref,
        error_code: BOARD,
        status: "ok",
      },
    ]);
    expect(listBoardDecisions(f.holds)).toMatchObject([
      { ref: f.ref, by: f.user.sub, how: "browser", decision: "allow", decidedAt: f.now },
    ]);
  });

  it("keeps the decision when the audit event cannot be written", async () => {
    const f = await fixture();
    f.cache.exec("DROP TABLE event_log");
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      expect(await approve(f, await signed(f, "approve"))).toBe(true);
      expect(stderr.mock.calls.join("")).toContain("audit event was not recorded");
    } finally {
      stderr.mockRestore();
    }
    expect(f.gate(envelope)).toEqual({ approval: "allow" });
  });

  it("refuses a choice that does not match its ceremony", async () => {
    const f = await fixture();
    expect(await approve(f, await signed(f, "decline"))).toBe(false);
    expect(listBoardHolds(f.holds)[0]?.decision).toBeNull();
  });

  it("refuses an operator without admin:board, before and after the ceremony", async () => {
    const f = await fixture(null);
    expect(
      await f.decisions.beginVerification(f.ref, f.session, "approve", f.rp, () => f.now),
    ).toBeUndefined();
    setScopes(f.oauth, f.user.sub, "admin:board");
    const assertion = await signed(f, "approve");
    setScopes(f.oauth, f.user.sub, "read:notes");
    expect(await approve(f, assertion)).toBe(false);
    expect(listBoardHolds(f.holds)[0]?.decision).toBeNull();
  });

  it("cannot also apply a decision once the CLI has decided the hold", async () => {
    const f = await fixture();
    const assertion = await signed(f, "approve");
    decideBoardHold(f.holds, f.ref, "deny", { by: "cli", how: "cli", now: () => f.now });
    expect(await approve(f, assertion)).toBe(false);
    const [hold] = listBoardHolds(f.holds, { all: true });
    expect([hold?.decision, hold?.decidedBy]).toEqual(["deny", "cli"]);
    // It stays in the list until its retry, and cannot be opened or decided.
    expect(f.decisions.waiting(f.session, f.now)).toMatchObject({
      holds: [{ ref: f.ref, decision: "deny" }],
      senders: [{ sender: "alice", held: 1, decided: 1 }],
    });
    expect(f.decisions.held(f.ref, f.session, f.now)).toBeUndefined();
    expect(
      await f.decisions.beginVerification(f.ref, f.session, "approve", f.rp, () => f.now),
    ).toBeUndefined();
  });

  it("offers no ceremony for a reference that names no pending hold", async () => {
    const f = await fixture();
    const other = `sha256:${"0".repeat(64)}`;
    expect(
      await f.decisions.beginVerification(other, f.session, "approve", f.rp, () => f.now),
    ).toBeUndefined();
  });
});
