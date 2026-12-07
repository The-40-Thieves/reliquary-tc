import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import {
  claimOperator,
  createSession,
  deleteSession,
  lookupSession,
} from "../src/auth/as-operator-store";
import { appendReviewAudit, recoverInterruptedReviewAudit } from "../src/auth/review-audit";
import { type ApprovedReview, ReviewExecutions } from "../src/auth/review-execution";
import { PendingReviewStore } from "../src/auth/review-pending";
import { copyPrepared, type PreparedWriteNoteReview } from "../src/auth/review-prepared";
import { provisionOauthDb } from "../src/db/provision";
import type { Database } from "../src/db/types";
import { openMemoryDb } from "./helpers";
import { enrolledReviewerFixture, preparedReviewFixture } from "./review-fixture";

const baseline = vi.hoisted(() => ({ matches: true }));
vi.mock("../src/vault/review-baseline", () => ({
  managedReviewBaselineMatches: () => baseline.matches,
}));

const NOW = 1_800_000_000_000;
const LIFETIME = 15 * 60_000;
const WINDOW = 2 * 60_000;
const ROOT = "/data/vault";
const OUTCOMES = ["completed", "failed", "uncertain"] as const;
const CALLER_FIELDS = ["callerSub", "clientId", "grantId", "vault", "resource"] as const;

type Approved = Awaited<ReturnType<typeof approvedFixture>>;

function events(db: Database): string[] {
  return (
    db.prepare("SELECT event FROM review_audit ORDER BY id").all() as { event: string }[]
  ).map((row) => row.event);
}

/** Make the audit log refuse the named events, the way a full or failing store would. */
function refuseAudit(db: Database, pattern: string): () => void {
  db.exec(
    `CREATE TRIGGER refuse_audit BEFORE INSERT ON review_audit WHEN NEW.event LIKE '${pattern}'
     BEGIN SELECT RAISE(ABORT, 'fixture audit refusal'); END`,
  );
  return () => db.exec("DROP TRIGGER refuse_audit");
}

/** A review admitted at NOW and approved by a real passkey ceremony at `approvedAt`. */
async function approvedFixture(db: Database, approvedAt = NOW) {
  baseline.matches = true;
  const enrolled = await enrolledReviewerFixture(db, NOW);
  const store = new PendingReviewStore(db);
  const reviewer = { current: true };
  const fixture = preparedReviewFixture(
    { vaultId: "main", root: ROOT, rel: "agenda.md", before: "Before", after: "After" },
    enrolled.user.sub,
  );
  const prepared = { ...fixture, reviewerIsCurrent: () => reviewer.current };
  const reviewId = store.add(prepared, NOW);
  if (!reviewId) throw new Error("fixture review unavailable");
  const { session, rp, authenticator } = enrolled;
  expect(store.present(reviewId, session, approvedAt)).toBeDefined();
  const options = await store.beginVerification(reviewId, session, "approve", rp, () => approvedAt);
  if (!options) throw new Error("fixture ceremony unavailable");
  const assertion = authenticator.assert(options);
  expect(await store.finishApproval(reviewId, session, assertion, () => approvedAt)).toBe(true);
  return { ...enrolled, store, prepared, reviewId, reviewer };
}

function claimed({ store, prepared }: Approved, at = NOW + 1) {
  const claim = store.claimExecution(prepared, at);
  if (!claim) throw new Error("fixture claim unavailable");
  return claim;
}

async function withApproved(run: (fixture: Approved, db: Database) => void | Promise<void>) {
  const db = openMemoryDb();
  try {
    await run(await approvedFixture(db), db);
  } finally {
    db.close();
  }
}

it("claims an approved review for execution exactly once", () =>
  withApproved(({ store, prepared, reviewId }, db) => {
    const claim = store.claimExecution(prepared, NOW + 1);
    expect(claim).toEqual({ reviewId, effect: prepared.effect });
    expect(Object.isFrozen(claim)).toBe(true);
    expect(store.claimExecution(prepared, NOW + 1)).toBeUndefined();
    expect(store.claimExecution(prepared, NOW + 2)).toBeUndefined();
    expect(events(db)).toEqual(["requested", "approved", "execution_started"]);
    expect(store.status(reviewId, prepared.currentCaller, NOW + 2)).toEqual({
      state: "executing",
      recordedAt: NOW + 1,
    });
  }));

it.each([
  { approvedAt: NOW, deadline: NOW + WINDOW },
  { approvedAt: NOW + 60_000, deadline: NOW + 60_000 + WINDOW },
  { approvedAt: NOW + LIFETIME - 30_000, deadline: NOW + LIFETIME },
])("claims only inside the execution window ($approvedAt, $deadline)", async (bounds) => {
  for (const [at, allowed] of [
    [bounds.deadline - 1, true],
    [bounds.deadline, false],
    [bounds.deadline + 1, false],
  ] as const) {
    const db = openMemoryDb();
    try {
      const { store, prepared } = await approvedFixture(db, bounds.approvedAt);
      expect(store.claimExecution(prepared, at) !== undefined).toBe(allowed);
      expect(events(db).at(-1)).toBe(allowed ? "execution_started" : "expired");
      expect(store.claimExecution(prepared, bounds.deadline - 1)).toBeUndefined();
    } finally {
      db.close();
    }
  }
});

it.each(CALLER_FIELDS)("refuses a claim whose live caller differs in %s", (field) =>
  withApproved((fixture, db) => {
    const { store, prepared } = fixture;
    const other = { ...prepared.caller, [field]: "another" };
    expect(
      store.claimExecution({ ...prepared, currentCaller: () => other }, NOW + 1),
    ).toBeUndefined();
    expect(store.claimExecution({ ...prepared, caller: other }, NOW + 1)).toBeUndefined();
    expect(
      store.claimExecution({ ...prepared, currentCaller: () => undefined }, NOW + 1),
    ).toBeUndefined();
    expect(events(db)).toEqual(["requested", "approved"]);
    expect(claimed(fixture).reviewId).toBe(fixture.reviewId);
  }),
);

it("refuses a claim with another operation fingerprint or a changed effect", () =>
  withApproved((fixture, db) => {
    const { store, prepared } = fixture;
    const { effect } = prepared;
    const changed = [
      { ...prepared, operationFingerprint: "1".repeat(64) },
      { ...prepared, operationFingerprint: "" },
      { ...prepared, effect: { ...effect, after: "After " } },
      { ...prepared, effect: { ...effect, before: "Before " } },
      { ...prepared, effect: { ...effect, rel: "minutes.md" } },
      { ...prepared, effect: { ...effect, root: "/data/other" } },
      { ...prepared, designationId: "another-designation" },
      { ...prepared, operatorSub: "another-operator" },
    ];
    for (const request of changed) expect(store.claimExecution(request, NOW + 1)).toBeUndefined();
    expect(events(db)).toEqual(["requested", "approved"]);
    expect(claimed(fixture).effect).toEqual(effect);
  }));

it("refuses a claim once the reviewed baseline has changed", () =>
  withApproved(({ store, prepared, reviewId }, db) => {
    baseline.matches = false;
    expect(store.claimExecution(prepared, NOW + 1)).toBeUndefined();
    baseline.matches = true;
    expect(store.claimExecution(prepared, NOW + 2)).toBeUndefined();
    expect(events(db)).not.toContain("execution_started");
    expect(store.status(reviewId, prepared.currentCaller, NOW + 2)?.state).toBe("invalidated");
  }));

it("refuses a claim after the approving operator session has ended", () =>
  withApproved(({ store, prepared, sessionId }, db) => {
    deleteSession(db, sessionId);
    expect(store.claimExecution(prepared, NOW + 1)).toBeUndefined();
    expect(events(db)).not.toContain("execution_started");
    expect(store.claimExecution(prepared, NOW + 2)).toBeUndefined();
  }));

it("refuses a claim when the reviewer is no longer current", () =>
  withApproved(({ store, prepared, reviewer }, db) => {
    reviewer.current = false;
    expect(store.claimExecution(prepared, NOW + 1)).toBeUndefined();
    reviewer.current = true;
    expect(store.claimExecution(prepared, NOW + 2)).toBeUndefined();
    expect(events(db)).not.toContain("execution_started");
  }));

it("claims nothing and keeps the approval in place while the audit log is unavailable", () =>
  withApproved((fixture, db) => {
    const { store, prepared, reviewId, session } = fixture;
    const restore = refuseAudit(db, "execution_started");
    expect(store.claimExecution(prepared, NOW + 1)).toBeUndefined();
    expect(events(db)).toEqual(["requested", "approved"]);
    expect(store.status(reviewId, prepared.currentCaller, NOW + 1)).toEqual({
      state: "approved",
      expiresAt: NOW + WINDOW,
    });
    expect(store.add(prepared, NOW + 1)).toBe(reviewId);
    expect(store.listForSession(session, NOW + 1)).toEqual([]);
    restore();
    expect(claimed(fixture, NOW + 2).reviewId).toBe(reviewId);
  }));

function expectUntouchedByInvalidation(fixture: Approved, db: Database): void {
  const { store, prepared, reviewId, session, user } = fixture;
  const note = resolve(ROOT, prepared.effect.rel);
  const before = events(db);
  expect(store.invalidateWritePaths(ROOT, [note], NOW + 2)).toBe(0);
  expect(store.invalidateNote(prepared.effect, NOW + 2)).toBe(0);
  expect(store.invalidateDesignation(prepared.designationId, NOW + 2)).toBe(0);
  expect(store.invalidateAccount(user.sub, NOW + 2)).toBe(0);
  expect(store.invalidateAll(NOW + 2)).toBe(0);
  expect(store.cancel(reviewId, prepared.currentCaller, NOW + 2)).toBe(false);
  expect(store.listForSession(session, NOW + 2)).toEqual([]);
  expect(store.present(reviewId, session, NOW + 2)).toBeUndefined();
  expect(store.presentWithIdentity(reviewId, session, NOW + 2)).toBeUndefined();
  baseline.matches = false;
  expect(store.expire(NOW + 3)).toBe(0);
  expect(store.expire(NOW + LIFETIME + 1)).toBe(0);
  baseline.matches = true;
  expect(events(db)).toEqual(before);
  expect(store.isOpenFor(db)).toBe(true);
}

it("keeps an executing review out of invalidation, cleanup, expiry and the browser", () =>
  withApproved((fixture, db) => {
    const { store, prepared, reviewId } = fixture;
    const other = { ...prepared.caller, callerSub: "another" };
    const second = store.add({ ...prepared, caller: other, currentCaller: () => other }, NOW);
    expect(second).toBeDefined();
    const claim = claimed(fixture);
    const note = resolve(ROOT, prepared.effect.rel);
    expect(store.invalidateWritePaths(ROOT, [note], NOW + 2)).toBe(1);
    expect(events(db)).toEqual([
      "requested",
      "approved",
      "requested",
      "execution_started",
      "invalidated",
    ]);
    expectUntouchedByInvalidation(fixture, db);
    expect(store.status(reviewId, prepared.currentCaller, NOW + LIFETIME + 1)).toEqual({
      state: "executing",
      recordedAt: NOW + 1,
    });
    expect(store.finishExecution(claim, "completed", NOW + LIFETIME + 2)).toBe("completed");
  }));

it("refuses a fresh review of the identical comparison while it is executing", () =>
  withApproved((fixture) => {
    const { store, prepared } = fixture;
    const claim = claimed(fixture);
    expect(store.add(prepared, NOW + 2)).toBeUndefined();
    expect(store.finishExecution(claim, "failed", NOW + 3)).toBe("failed");
    const fresh = store.admit(prepared, NOW + 4);
    expect(fresh?.created).toBe(true);
    expect(fresh?.reviewId).not.toBe(fixture.reviewId);
  }));

it.each(OUTCOMES)("records %s once and leaves the approval spent", (outcome) =>
  withApproved((fixture, db) => {
    const { store, prepared, reviewId } = fixture;
    const claim = claimed(fixture);
    const started = ["requested", "approved", "execution_started"];
    expect(store.finishExecution({ ...claim }, outcome, NOW + 2)).toBe("uncertain");
    expect(events(db)).toEqual(started);
    expect(store.finishExecution(claim, outcome, NOW + 2)).toBe(outcome);
    expect(events(db)).toEqual([...started, `execution_${outcome}`]);
    expect(store.finishExecution(claim, "completed", NOW + 3)).toBe("uncertain");
    expect(events(db)).toHaveLength(4);
    expect(store.claimExecution(prepared, NOW + 3)).toBeUndefined();
    const status = { state: outcome, recordedAt: NOW + 2 };
    expect(store.status(reviewId, prepared.currentCaller, NOW + 3)).toEqual(status);
    expect(store.status(reviewId, prepared.currentCaller, NOW + 2 + 119_999)).toEqual(status);
    expect(store.status(reviewId, prepared.currentCaller, NOW + 2 + 120_000)).toBeUndefined();
    expect(store.isOpenFor(db)).toBe(true);
  }),
);

it("reports uncertainty and closes the store when the outcome cannot be recorded", () =>
  withApproved((fixture, db) => {
    const { store, prepared, reviewId } = fixture;
    const claim = claimed(fixture);
    const restore = refuseAudit(db, "execution_completed");
    expect(store.finishExecution(claim, "completed", NOW + 2)).toBe("uncertain");
    restore();
    expect(events(db)).toEqual([
      "requested",
      "approved",
      "execution_started",
      "execution_uncertain",
    ]);
    expect(store.isOpenFor(db)).toBe(false);
    expect(store.status(reviewId, prepared.currentCaller, NOW + 3)).toBeUndefined();
    expect(store.claimExecution(prepared, NOW + 3)).toBeUndefined();
    expect(store.add(prepared, NOW + 3)).toBeUndefined();
    expect(store.finishExecution(claim, "completed", NOW + 3)).toBe("uncertain");
    expect(events(db)).toHaveLength(4);
  }));

it("leaves an unrecordable outcome to startup recovery, never to a reusable approval", () =>
  withApproved((fixture, db) => {
    const { store, prepared } = fixture;
    const claim = claimed(fixture);
    const restore = refuseAudit(db, "execution_%");
    expect(store.finishExecution(claim, "failed", NOW + 2)).toBe("uncertain");
    restore();
    expect(events(db)).toEqual(["requested", "approved", "execution_started"]);
    expect(store.isOpenFor(db)).toBe(false);
    expect(store.claimExecution(prepared, NOW + 3)).toBeUndefined();
    expect(new PendingReviewStore(db).claimExecution(prepared, NOW + 3)).toBeUndefined();
    expect(recoverInterruptedReviewAudit(db, NOW + 4)).toBe(1);
    expect(events(db).at(-1)).toBe("execution_uncertain");
  }));

it("ends an executing review as uncertain when the store closes", () =>
  withApproved((fixture, db) => {
    const { store, prepared, reviewId } = fixture;
    const claim = claimed(fixture);
    expect(store.close(NOW + 2)).toBe(0);
    const closed = ["requested", "approved", "execution_started", "execution_uncertain"];
    expect(events(db)).toEqual(closed);
    expect(store.finishExecution(claim, "completed", NOW + 3)).toBe("uncertain");
    expect(store.claimExecution(prepared, NOW + 3)).toBeUndefined();
    expect(store.status(reviewId, prepared.currentCaller, NOW + 3)).toBeUndefined();
    expect(store.close(NOW + 4)).toBe(0);
    expect(events(db)).toEqual(closed);
    expect(recoverInterruptedReviewAudit(db, NOW + 5)).toBe(0);
  }));

it("reports a shutdown audit failure and still spends an executing review", () =>
  withApproved((fixture, db) => {
    const { store, prepared } = fixture;
    const claim = claimed(fixture);
    const restore = refuseAudit(db, "execution_%");
    expect(() => store.close(NOW + 2)).toThrow("review audit unavailable");
    restore();
    expect(store.finishExecution(claim, "completed", NOW + 3)).toBe("uncertain");
    expect(store.claimExecution(prepared, NOW + 3)).toBeUndefined();
    expect(events(db)).toEqual(["requested", "approved", "execution_started"]);
  }));

it("recovers a history interrupted during execution as uncertain at startup", () => {
  const db = openMemoryDb();
  try {
    provisionOauthDb(db);
    const history = { auditId: "interrupted", designationId: "designation" };
    for (const [event, at] of [
      ["requested", NOW],
      ["approved", NOW + 1],
      ["execution_started", NOW + 2],
    ] as const)
      appendReviewAudit(db, { ...history, event, at });
    expect(recoverInterruptedReviewAudit(db, NOW + 1)).toBe(1);
    expect(recoverInterruptedReviewAudit(db, NOW + 3)).toBe(0);
    expect(db.prepare("SELECT event, at FROM review_audit ORDER BY id").all()).toEqual([
      { event: "requested", at: NOW },
      { event: "approved", at: NOW + 1 },
      { event: "execution_started", at: NOW + 2 },
      { event: "execution_uncertain", at: NOW + 2 },
    ]);
  } finally {
    db.close();
  }
});

it("shows execution states to the requester as metadata only", () =>
  withApproved((fixture) => {
    const { store, prepared, reviewId, user } = fixture;
    const other = { ...prepared.caller, grantId: "another-grant" };
    const claim = claimed(fixture);
    const seen = [store.status(reviewId, prepared.currentCaller, NOW + 2)];
    expect(store.status(reviewId, () => other, NOW + 2)).toBeUndefined();
    expect(store.status(reviewId, () => undefined, NOW + 2)).toBeUndefined();
    expect(store.finishExecution(claim, "uncertain", NOW + 3)).toBe("uncertain");
    seen.push(store.status(reviewId, prepared.currentCaller, NOW + 4));
    expect(store.status(reviewId, () => other, NOW + 4)).toBeUndefined();
    expect(seen.map((status) => status?.state)).toEqual(["executing", "uncertain"]);
    for (const status of seen) {
      expect(Object.keys(status ?? {}).sort()).toEqual(["recordedAt", "state"]);
      const text = JSON.stringify(status);
      for (const term of ["Before", "After", "agenda", user.sub, "operator", "designation"])
        expect(text).not.toContain(term);
    }
  }));

it("tells a new review from a coalesced one on admission", () => {
  const db = openMemoryDb();
  try {
    provisionOauthDb(db);
    baseline.matches = true;
    const store = new PendingReviewStore(db);
    const prepared = preparedReviewFixture(
      { vaultId: "main", root: ROOT, rel: "agenda.md", before: "Before", after: "After" },
      "operator",
    );
    const first = store.admit(prepared, NOW);
    expect(first).toEqual({ reviewId: expect.any(String), created: true });
    expect(store.admit(prepared, NOW + 1)).toEqual({ reviewId: first?.reviewId, created: false });
    expect(store.add(prepared, NOW + 2)).toBe(first?.reviewId);
    const changed = { ...prepared, operationFingerprint: "1".repeat(64) };
    expect(store.admit(changed, NOW + 3)).toBeUndefined();
    expect(events(db)).toEqual(["requested"]);
  } finally {
    db.close();
  }
});

const AT = NOW + 10;
const EFFECT = { vaultId: "main", root: ROOT, rel: "agenda.md", before: "Before", after: "After" };

/** The claim logic alone, with a hand-built approval, so that no store sweep or lookup can
 * refuse first and hide a missing check. */
function directFixture(db: Database) {
  provisionOauthDb(db);
  baseline.matches = true;
  const user = claimOperator(db, { username: "operator", passwordHash: "fixture", now: NOW });
  if (!user.ok) throw new Error("fixture account unavailable");
  const sessionId = createSession(db, user.sub, NOW);
  const session = lookupSession(db, sessionId, NOW);
  const request = preparedReviewFixture(EFFECT, user.sub);
  const state: { reviewer: boolean; caller: typeof request.caller | undefined } = {
    reviewer: true,
    caller: request.caller,
  };
  const prepared = copyPrepared({
    ...request,
    currentCaller: () => state.caller,
    reviewerIsCurrent: () => state.reviewer,
  });
  if (!session || !prepared) throw new Error("fixture review unavailable");
  const history = { auditId: "audit", designationId: prepared.designationId };
  appendReviewAudit(db, { ...history, event: "requested", at: NOW });
  appendReviewAudit(db, { ...history, event: "approved", at: AT });
  const review = {
    ...history,
    reviewId: "review",
    prepared,
    createdAt: NOW,
    expiresAt: NOW + LIFETIME,
  };
  const approved = { review, approval: { approvedAt: AT, expiresAt: AT + WINDOW }, session };
  return { db, executions: new ReviewExecutions(db), approved, request, sessionId, state };
}

type Direct = ReturnType<typeof directFixture>;
type Attempt = { approved?: ApprovedReview; request?: PreparedWriteNoteReview; now?: number };

const within = (f: Direct, approvedAt: number, expiresAt: number, reviewExpiresAt?: number) => ({
  ...f.approved,
  review: { ...f.approved.review, expiresAt: reviewExpiresAt ?? f.approved.review.expiresAt },
  approval: { approvedAt, expiresAt },
});

const REFUSALS: Record<string, (f: Direct) => Attempt> = {
  "no bound session": (f) => ({ approved: { ...f.approved, session: undefined } }),
  "an ended session": (f) => {
    deleteSession(f.db, f.sessionId);
    return {};
  },
  "the approval deadline": (f) => ({ approved: within(f, AT, AT + 40), now: AT + 40 }),
  "the two minute window": (f) => ({ approved: within(f, AT, NOW + LIFETIME), now: AT + WINDOW }),
  "the review deadline": (f) => ({ approved: within(f, AT, AT + WINDOW, AT + 60), now: AT + 60 }),
  "an approval the audit log does not hold": (f) => ({ approved: within(f, AT + 1, AT + WINDOW) }),
  "a reviewer who is no longer current": (f) => {
    f.state.reviewer = false;
    return {};
  },
  "a changed baseline": () => {
    baseline.matches = false;
    return {};
  },
  "a requester who is no longer current": (f) => {
    f.state.caller = undefined;
    return {};
  },
  "another fingerprint": (f) => ({
    request: { ...f.request, operationFingerprint: "1".repeat(64) },
  }),
  "a changed effect": (f) => ({ request: { ...f.request, effect: { ...EFFECT, after: "Other" } } }),
  "another live caller": (f) => ({
    request: { ...f.request, currentCaller: () => ({ ...f.request.caller, grantId: "another" }) },
  }),
};

it.each(Object.entries(REFUSALS))(
  "refuses inside the claim transaction for %s",
  (_name, attempt) => {
    const db = openMemoryDb();
    try {
      const f = directFixture(db);
      const { approved = f.approved, request = f.request, now = AT + 2 } = attempt(f);
      expect(f.executions.claim(request, now, () => approved)).toBeUndefined();
      expect(events(db)).toEqual(["requested", "approved"]);
      expect(f.executions.status("review", f.request.caller)).toBeUndefined();
    } finally {
      baseline.matches = true;
      db.close();
    }
  },
);

it.each([
  (f: Direct) => ({ approved: within(f, AT, AT + 40), now: AT + 39 }),
  (f: Direct) => ({ approved: within(f, AT, NOW + LIFETIME), now: AT + WINDOW - 1 }),
  (f: Direct) => ({ approved: within(f, AT, AT + WINDOW, AT + 60), now: AT + 59 }),
])("claims just inside each bound of the claim transaction (%#)", (attempt) => {
  const db = openMemoryDb();
  try {
    const f = directFixture(db);
    const { approved, now } = attempt(f);
    expect(f.executions.claim(f.request, now, () => approved)).toBeDefined();
    expect(f.executions.claim(f.request, now, () => approved)).toBeUndefined();
    expect(events(db)).toEqual(["requested", "approved", "execution_started"]);
  } finally {
    db.close();
  }
});

it("refuses when the approval changes between the lookup and the commit", () => {
  const db = openMemoryDb();
  try {
    const f = directFixture(db);
    const replaced = { ...f.approved, review: { ...f.approved.review } };
    for (const second of [undefined, replaced]) {
      let lookups = 0;
      const approved = () => (lookups++ === 0 ? f.approved : second);
      expect(f.executions.claim(f.request, AT + 2, approved)).toBeUndefined();
      expect(lookups).toBe(2);
    }
    expect(events(db)).toEqual(["requested", "approved"]);
  } finally {
    db.close();
  }
});
