// What a reviewer is shown about a request after deciding it: the decision, and the outcome read
// from the audit history. Decisions go through the real passkey ceremony of the pending store.
import { expect, it, vi } from "vitest";
import { createSession, deleteSession, lookupSession } from "../src/auth/as-operator-store";
import { appendReviewAudit } from "../src/auth/review-audit";
import { DecidedReviews } from "../src/auth/review-decided";
import { decidedOutcomeText } from "../src/auth/review-outcome";
import { PendingReviewStore } from "../src/auth/review-pending";
import { copyPrepared } from "../src/auth/review-prepared";
import type { Database } from "../src/db/types";
import { openMemoryDb } from "./helpers";
import { enrolledReviewerFixture, preparedReviewFixture } from "./review-fixture";

vi.mock("../src/vault/review-baseline", () => ({ managedReviewBaselineMatches: () => true }));

const NOW = 1_800_000_000_000;
const DAY = 24 * 3_600_000;
const WINDOW = 2 * 60_000;
const WAITING = "Approved. Waiting for the requester to send the request again.";
const UNAVAILABLE = "Outcome unavailable.";

type Choice = "approve" | "decline";
type Stage = Awaited<ReturnType<typeof stageOf>>;

async function stageOf(db: Database) {
  const enrolled = await enrolledReviewerFixture(db, NOW);
  return { ...enrolled, db, store: new PendingReviewStore(db) };
}

async function withStage(run: (stage: Stage) => void | Promise<void>) {
  const db = openMemoryDb();
  try {
    await run(await stageOf(db));
  } finally {
    db.close();
  }
}

function requestFor(operatorSub: string, rel = "agenda.md") {
  const effect = { vaultId: "main", root: "/data/vault", rel, before: "Before", after: "After" };
  return preparedReviewFixture(effect, operatorSub);
}

/** One review admitted and decided at `at` with the enrolled passkey. */
async function decide(stage: Stage, choice: Choice, at = NOW) {
  const { store, session, rp, authenticator } = stage;
  const prepared = requestFor(stage.user.sub);
  const reviewId = store.add(prepared, at);
  if (!reviewId) throw new Error("fixture review unavailable");
  expect(store.present(reviewId, session, at)).toBeDefined();
  const options = await store.beginVerification(reviewId, session, choice, rp, () => at);
  if (!options) throw new Error("fixture ceremony unavailable");
  const finish = choice === "approve" ? "finishApproval" : "finishDecline";
  const done = await store[finish](reviewId, session, authenticator.assert(options), () => at);
  return { prepared, reviewId, done };
}

const shown = (stage: Stage, at = NOW + 1) =>
  stage.store.decidedForSession(stage.session, at).map(decidedOutcomeText);

/** A current session for `sub`, opened at `at`. */
function sessionAt(db: Database, sub: string, at: number) {
  const id = createSession(db, sub, at);
  const session = lookupSession(db, id, at);
  if (!session) throw new Error("fixture session unavailable");
  return { id, session };
}

function secondOperator(db: Database) {
  db.prepare(
    "INSERT INTO users (sub, username, password_hash, created_at) VALUES ('second', 'second', 'fixture', ?)",
  ).run(NOW);
  return sessionAt(db, "second", NOW).session;
}

/** A decided review as the pending store hands it over, without any audit history. */
function decidedBy(operatorSub: string, n: number) {
  const prepared = copyPrepared(requestFor(operatorSub, `${n}.md`));
  if (!prepared) throw new Error("fixture review unavailable");
  const at = NOW + n;
  return { reviewId: `review-${n}`, auditId: `audit-${n}`, prepared, createdAt: at, expiresAt: at };
}

it("records an approval as metadata only, with no content, handle or requester", () =>
  withStage(async (stage) => {
    const { reviewId, done } = await decide(stage, "approve");
    expect(done).toBe(true);
    const rows = stage.store.decidedForSession(stage.session, NOW + 1);
    expect(rows).toEqual([
      {
        vaultId: "main",
        path: "agenda.md",
        decision: "approved",
        decidedAt: NOW,
        latest: { event: "approved", at: NOW },
      },
    ]);
    const audit = stage.db.prepare("SELECT audit_id AS id FROM review_audit").get() as {
      id: string;
    };
    const held = JSON.stringify(rows);
    for (const secret of [reviewId, audit.id, "Before", "After", "requester", "grant", "agent"])
      expect(held).not.toContain(secret);
  }));

it("records nothing when the audit log refuses the decision", () =>
  withStage(async (stage) => {
    stage.db.exec(
      `CREATE TRIGGER refuse_decision BEFORE INSERT ON review_audit WHEN NEW.event = 'approved'
       BEGIN SELECT RAISE(ABORT, 'fixture audit refusal'); END`,
    );
    expect((await decide(stage, "approve")).done).toBe(false);
    expect(stage.store.decidedForSession(stage.session, NOW + 1)).toEqual([]);
  }));

it("says a decline wrote nothing", () =>
  withStage(async (stage) => {
    expect((await decide(stage, "decline")).done).toBe(true);
    expect(shown(stage)).toEqual(["Declined. Nothing was written."]);
  }));

it("follows an approval from waiting to in progress", () =>
  withStage(async (stage) => {
    const { prepared } = await decide(stage, "approve");
    expect(shown(stage)).toEqual([WAITING]);
    expect(stage.store.claimExecution(prepared, NOW + 1)).toBeDefined();
    expect(shown(stage, NOW + 2)).toEqual(["Approved. The write is in progress."]);
    expect(stage.store.decidedForSession(stage.session, NOW + 2)[0]?.latest).toEqual({
      event: "execution_started",
      at: NOW + 1,
    });
  }));

it.each([
  ["completed", "Approved and written."],
  ["failed", "Approved, but not written. The note had changed or the write was refused."],
  [
    "uncertain",
    "Approved, but the server could not confirm whether the note was written. Check the note.",
  ],
] as const)("says how an execution that %s ended", (outcome, text) =>
  withStage(async (stage) => {
    const { prepared } = await decide(stage, "approve");
    const claim = stage.store.claimExecution(prepared, NOW + 1);
    if (!claim) throw new Error("fixture claim unavailable");
    expect(stage.store.finishExecution(claim, outcome, NOW + 2)).toBe(outcome);
    expect(shown(stage, NOW + 3)).toEqual([text]);
  }),
);

it("says an approval expired unused", () =>
  withStage(async (stage) => {
    await decide(stage, "approve");
    expect(stage.store.expire(NOW + WINDOW)).toBe(1);
    expect(shown(stage, NOW + WINDOW)).toEqual([
      "Approved, but it expired before the requester used it. Nothing was written.",
    ]);
  }));

it.each(["invalidated", "cancelled"] as const)(
  "says an approval was withdrawn when it is %s",
  (how) =>
    withStage(async (stage) => {
      const { prepared, reviewId } = await decide(stage, "approve");
      if (how === "cancelled")
        expect(stage.store.cancel(reviewId, prepared.currentCaller, NOW + 1)).toBe(true);
      else expect(stage.store.invalidateNote(prepared.effect, NOW + 1)).toBe(1);
      expect(shown(stage, NOW + 2)).toEqual([
        "Approved, then withdrawn by the server. Nothing was written.",
      ]);
    }),
);

it("says the outcome is unavailable when the history is missing or cannot be read", () =>
  withStage(async (stage) => {
    await decide(stage, "approve");
    stage.db.exec("DELETE FROM review_audit");
    expect(shown(stage)).toEqual([UNAVAILABLE]);
    stage.db.exec("ALTER TABLE review_audit RENAME TO review_audit_gone");
    expect(shown(stage, NOW + 2)).toEqual([UNAVAILABLE]);
  }));

it("says the outcome is unavailable when the history does not fit the recorded decision", () =>
  withStage(({ db, user, session }) => {
    const decided = new DecidedReviews();
    const review = decidedBy(user.sub, 1);
    const record = { auditId: review.auditId, designationId: review.prepared.designationId };
    appendReviewAudit(db, { ...record, event: "requested", at: NOW });
    appendReviewAudit(db, { ...record, event: "approved", at: NOW + 1 });
    decided.record(review, "declined", NOW + 1);
    expect(decided.listForSession(db, session, NOW + 2).map(decidedOutcomeText)).toEqual([
      UNAVAILABLE,
    ]);
    const row = {
      vaultId: "main",
      path: "a.md",
      decision: "approved",
      decidedAt: NOW + 5,
    } as const;
    expect(decidedOutcomeText({ ...row, latest: { event: "approved", at: NOW } })).toBe(
      UNAVAILABLE,
    );
    expect(decidedOutcomeText({ ...row, latest: { event: "requested", at: NOW + 5 } })).toBe(
      UNAVAILABLE,
    );
    expect(decidedOutcomeText(row)).toBe(UNAVAILABLE);
  }));

it("shows an operator only that operator's decisions, and nothing to an ended session", () =>
  withStage(({ db, user, session, sessionId }) => {
    const other = secondOperator(db);
    const decided = new DecidedReviews();
    decided.record(decidedBy(user.sub, 1), "approved", NOW + 1);
    decided.record(decidedBy("second", 2), "declined", NOW + 2);
    expect(decided.listForSession(db, session, NOW + 3).map((row) => row.path)).toEqual(["1.md"]);
    expect(decided.listForSession(db, other, NOW + 3).map((row) => row.path)).toEqual(["2.md"]);
    deleteSession(db, sessionId);
    expect(decided.listForSession(db, session, NOW + 3)).toEqual([]);
    expect(decided.listForSession(db, { ...other, sub: user.sub }, NOW + 3)).toEqual([]);
  }));

it("keeps 200 decisions overall, oldest dropped first, and shows the newest 20", () =>
  withStage(({ db, user, session }) => {
    const other = secondOperator(db);
    const decided = new DecidedReviews();
    decided.record(decidedBy("second", 0), "approved", NOW);
    for (let n = 1; n < 200; n++) decided.record(decidedBy(user.sub, n), "approved", NOW + n);
    expect(decided.listForSession(db, other, NOW + 200)).toHaveLength(1);
    const newest = decided.listForSession(db, session, NOW + 200).map((row) => row.path);
    expect(newest).toEqual(Array.from({ length: 20 }, (_, i) => `${199 - i}.md`));
    decided.record(decidedBy(user.sub, 200), "approved", NOW + 200);
    expect(decided.listForSession(db, other, NOW + 201)).toEqual([]);
    expect(decided.listForSession(db, session, NOW + 201)[0]?.path).toBe("200.md");
  }));

it("forgets a decision 24 hours after it was made, by the caller's clock", () =>
  withStage(({ db, user }) => {
    const decided = new DecidedReviews();
    decided.record(decidedBy(user.sub, 0), "approved", NOW);
    const late = sessionAt(db, user.sub, NOW + DAY - 1).session;
    expect(decided.listForSession(db, late, NOW + DAY - 1)).toHaveLength(1);
    expect(decided.listForSession(db, late, NOW + DAY)).toEqual([]);
    expect(decided.listForSession(db, late, NOW + DAY - 1)).toEqual([]);
  }));

it("lists nothing for an ended session or a closed store", () =>
  withStage(async (stage) => {
    await decide(stage, "approve");
    const fresh = sessionAt(stage.db, stage.user.sub, NOW);
    expect(stage.store.decidedForSession(fresh.session, NOW + 1)).toHaveLength(1);
    deleteSession(stage.db, fresh.id);
    expect(stage.store.decidedForSession(fresh.session, NOW + 1)).toEqual([]);
    stage.store.close(NOW + 2);
    expect(stage.store.decidedForSession(stage.session, NOW + 2)).toEqual([]);
  }));
