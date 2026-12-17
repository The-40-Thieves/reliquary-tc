// Held board writes decided from a browser. Only an operator whose account explicitly lists
// `admin:board` may decide, and only with a passkey; the decision lands on the same board_holds row
// the CLI decides, so the board's identical retry commits once.
import { describe, expect, it } from "vitest";
import { boardApprovalGate, decideBoardHold, listBoardHolds } from "../src/auth/board-approvals";
import { BoardReviewDecisions, mayDecideBoardHolds } from "../src/auth/board-review";
import { provisionAuthDb } from "../src/db/provision";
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
  const decisions = new BoardReviewDecisions(oauth, holds, reviewer.rp);
  return { ...reviewer, oauth, holds, gate, ref, decisions, now };
}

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
    expect(f.decisions.pending(f.session, f.now)?.map((h) => [h.ref, h.envelope])).toEqual([
      [f.ref, expect.stringContaining('"note":"done"')],
    ]);
    expect(f.decisions.held(f.ref, f.session, f.now)?.ref).toBe(f.ref);
    setScopes(f.oauth, f.user.sub, null);
    expect(f.decisions.pending(f.session, f.now)).toBeUndefined();
    expect(f.decisions.held(f.ref, f.session, f.now)).toBeUndefined();
  });

  it("approves with a passkey, and the identical retry commits once", async () => {
    const f = await fixture();
    const options = await f.decisions.beginVerification(
      f.ref,
      f.session,
      "approve",
      f.rp,
      () => f.now,
    );
    if (!options) throw new Error("no ceremony");
    expect(options.userVerification).toBe("required");
    const assertion = f.authenticator.assert(options);
    expect(await f.decisions.finishApproval(f.ref, f.session, assertion, () => f.now)).toBe(true);
    const [hold] = listBoardHolds(f.holds, { all: true });
    expect([hold?.decision, hold?.decidedBy]).toEqual(["allow", f.user.sub]);
    expect(f.gate(envelope)).toEqual({ approval: "allow" });
    expect(f.gate(envelope)).toEqual({ approval: "hold", ref: f.ref });
    // The same assertion cannot decide again.
    expect(await f.decisions.finishApproval(f.ref, f.session, assertion, () => f.now)).toBe(false);
  });

  it("declines with a passkey, and the identical retry is refused", async () => {
    const f = await fixture();
    const options = await f.decisions.beginVerification(
      f.ref,
      f.session,
      "decline",
      f.rp,
      () => f.now,
    );
    if (!options) throw new Error("no ceremony");
    expect(
      await f.decisions.finishDecline(
        f.ref,
        f.session,
        f.authenticator.assert(options),
        () => f.now,
      ),
    ).toBe(true);
    expect(f.gate(envelope)).toEqual({ approval: "deny" });
  });

  it("refuses a choice that does not match its ceremony", async () => {
    const f = await fixture();
    const options = await f.decisions.beginVerification(
      f.ref,
      f.session,
      "decline",
      f.rp,
      () => f.now,
    );
    if (!options) throw new Error("no ceremony");
    const assertion = f.authenticator.assert(options);
    expect(await f.decisions.finishApproval(f.ref, f.session, assertion, () => f.now)).toBe(false);
    expect(listBoardHolds(f.holds)[0]?.decision).toBeNull();
  });

  it("refuses an operator without admin:board, before and after the ceremony", async () => {
    const f = await fixture(null);
    expect(
      await f.decisions.beginVerification(f.ref, f.session, "approve", f.rp, () => f.now),
    ).toBeUndefined();
    setScopes(f.oauth, f.user.sub, "admin:board");
    const options = await f.decisions.beginVerification(
      f.ref,
      f.session,
      "approve",
      f.rp,
      () => f.now,
    );
    if (!options) throw new Error("no ceremony");
    setScopes(f.oauth, f.user.sub, "read:notes");
    expect(
      await f.decisions.finishApproval(
        f.ref,
        f.session,
        f.authenticator.assert(options),
        () => f.now,
      ),
    ).toBe(false);
    expect(listBoardHolds(f.holds)[0]?.decision).toBeNull();
  });

  it("cannot also apply a decision once the CLI has decided the hold", async () => {
    const f = await fixture();
    const options = await f.decisions.beginVerification(
      f.ref,
      f.session,
      "approve",
      f.rp,
      () => f.now,
    );
    if (!options) throw new Error("no ceremony");
    decideBoardHold(f.holds, f.ref, "deny", { by: "cli", now: () => f.now });
    expect(
      await f.decisions.finishApproval(
        f.ref,
        f.session,
        f.authenticator.assert(options),
        () => f.now,
      ),
    ).toBe(false);
    const [hold] = listBoardHolds(f.holds, { all: true });
    expect([hold?.decision, hold?.decidedBy]).toEqual(["deny", "cli"]);
  });

  it("offers no ceremony for a reference that names no pending hold", async () => {
    const f = await fixture();
    const other = `sha256:${"0".repeat(64)}`;
    expect(
      await f.decisions.beginVerification(other, f.session, "approve", f.rp, () => f.now),
    ).toBeUndefined();
  });
});
