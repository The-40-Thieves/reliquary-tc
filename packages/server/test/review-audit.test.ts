import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { expect, it } from "vitest";
import { openOauthDb } from "../src/auth/oauth-db";
import {
  appendReviewAudit,
  commitReviewAuditWith,
  MAX_REVIEW_AUDIT_EVENTS,
  pruneReviewAudit,
  recoverInterruptedReviewAudit,
} from "../src/auth/review-audit";
import { provisionOauthDb } from "../src/db/provision";
import { openMemoryDb } from "./helpers";
import { makeTempDir, rmTemp } from "./tmp";

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const request = { auditId: "review-history", designationId: "designation", at: NOW };

function authorityConfig(dir: string) {
  return ServerConfigSchema.parse({ cacheDir: dir, vaults: [{ id: "v1", path: dir }] });
}

function recordDeclinedHistory(db: ReturnType<typeof openMemoryDb>) {
  provisionOauthDb(db);
  appendReviewAudit(db, { ...request, event: "requested" });
  appendReviewAudit(db, { ...request, event: "declined", at: NOW + 1 });
}

it("keeps review history across a normal authority-store restart", async () => {
  const dir = makeTempDir("review-history-");
  const cfg = authorityConfig(dir);
  try {
    const first = await openOauthDb(cfg);
    try {
      appendReviewAudit(first.db, { ...request, event: "requested" });
    } finally {
      first.close();
    }
    const reopened = await openOauthDb(cfg);
    try {
      expect(reopened.db.prepare("SELECT audit_id, event FROM review_audit").all()).toEqual([
        { audit_id: request.auditId, event: "requested" },
      ]);
    } finally {
      reopened.close();
    }
  } finally {
    rmTemp(dir);
  }
});

it("reports unavailable storage rather than recording an event in memory", () => {
  const db = openMemoryDb();
  provisionOauthDb(db);
  db.close();
  expect(() => appendReviewAudit(db, { ...request, event: "requested" })).toThrow(
    "review audit unavailable",
  );
});

it("records only durable review event metadata in the authority store", () => {
  const db = openMemoryDb();
  try {
    recordDeclinedHistory(db);
    expect(
      db.prepare("SELECT audit_id, designation_id, event, at FROM review_audit ORDER BY id").all(),
    ).toEqual([
      {
        audit_id: request.auditId,
        designation_id: request.designationId,
        event: "requested",
        at: NOW,
      },
      {
        audit_id: request.auditId,
        designation_id: request.designationId,
        event: "declined",
        at: NOW + 1,
      },
    ]);
  } finally {
    db.close();
  }
});

it("retains the complete history until its terminal event expires", () => {
  const db = openMemoryDb();
  try {
    provisionOauthDb(db);
    appendReviewAudit(db, { ...request, event: "requested", at: NOW - 30 * DAY });
    appendReviewAudit(db, { ...request, event: "declined", at: NOW - 30 * DAY + 1 });
    expect(pruneReviewAudit(db, NOW)).toBe(0);
    expect(pruneReviewAudit(db, NOW + 1)).toBe(2);
    expect(db.prepare("SELECT event FROM review_audit").all()).toEqual([]);
  } finally {
    db.close();
  }
});

it("retains unfinished audit history until an outcome is recorded", () => {
  const db = openMemoryDb();
  try {
    provisionOauthDb(db);
    appendReviewAudit(db, { ...request, event: "requested", at: NOW - 31 * DAY });
    appendReviewAudit(db, { ...request, event: "approved", at: NOW - 31 * DAY + 1 });
    expect(pruneReviewAudit(db, NOW)).toBe(0);
    appendReviewAudit(db, { ...request, event: "invalidated" });
    expect(pruneReviewAudit(db, NOW + 30 * DAY)).toBe(3);
  } finally {
    db.close();
  }
});

it("holds a full retention window of history at the highest admission rate", () => {
  // One managed vault admits at most 10 reviews per 15 minutes; a history has at most 4 events.
  const perDay = 10 * 4 * 24 * 4;
  expect(MAX_REVIEW_AUDIT_EVENTS).toBeGreaterThanOrEqual(perDay * 30);
});

it("refuses a new event at capacity without evicting evidence", () => {
  const db = openMemoryDb();
  try {
    provisionOauthDb(db);
    db.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO review_audit (audit_id, designation_id, event, at)
       SELECT 'history-' || i, 'designation', 'requested', ? FROM n`,
    ).run(MAX_REVIEW_AUDIT_EVENTS, NOW);
    expect(() => appendReviewAudit(db, { ...request, event: "requested" })).toThrow(
      "review audit unavailable",
    );
    expect(db.prepare("SELECT COUNT(*) AS n FROM review_audit").get()).toEqual({
      n: MAX_REVIEW_AUDIT_EVENTS,
    });
  } finally {
    db.close();
  }
});

it("reserves sufficient audit capacity for a newly accepted review's entire outcome", () => {
  const db = openMemoryDb();
  try {
    provisionOauthDb(db);
    db.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO review_audit (audit_id, designation_id, event, at)
       SELECT 'history-' || i, 'designation', 'requested', ? FROM n
       UNION ALL
       SELECT 'history-' || i, 'designation', 'declined', ? FROM n`,
    ).run((MAX_REVIEW_AUDIT_EVENTS - 4) / 2, NOW, NOW + 1);
    appendReviewAudit(db, { ...request, event: "requested" });
    expect(() =>
      appendReviewAudit(db, { ...request, auditId: "next-history", event: "requested" }),
    ).toThrow("review audit unavailable");
    appendReviewAudit(db, { ...request, event: "approved", at: NOW + 1 });
    appendReviewAudit(db, { ...request, event: "execution_started", at: NOW + 2 });
    appendReviewAudit(db, { ...request, event: "execution_completed", at: NOW + 3 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM review_audit").get()).toEqual({
      n: MAX_REVIEW_AUDIT_EVENTS,
    });
  } finally {
    db.close();
  }
});

function recordInterruptedHistories(db: Parameters<typeof appendReviewAudit>[0]) {
  appendReviewAudit(db, { ...request, auditId: "pending", event: "requested" });
  appendReviewAudit(db, { ...request, auditId: "awaiting-execution", event: "requested" });
  appendReviewAudit(db, {
    ...request,
    auditId: "awaiting-execution",
    event: "approved",
    at: NOW + 1,
  });
  appendReviewAudit(db, { ...request, auditId: "executing", event: "requested" });
  appendReviewAudit(db, { ...request, auditId: "executing", event: "approved", at: NOW + 1 });
  appendReviewAudit(db, {
    ...request,
    auditId: "executing",
    event: "execution_started",
    at: NOW + 2,
  });
}

it("records interrupted histories without restoring decisions", async () => {
  const dir = makeTempDir("review-interrupted-");
  const cfg = authorityConfig(dir);
  try {
    const first = await openOauthDb(cfg);
    try {
      recordInterruptedHistories(first.db);
    } finally {
      first.close();
    }
    const reopened = await openOauthDb(cfg);
    try {
      expect(recoverInterruptedReviewAudit(reopened.db, NOW + 3)).toBe(3);
      expect(recoverInterruptedReviewAudit(reopened.db, NOW + 4)).toBe(0);
      expect(
        reopened.db
          .prepare("SELECT audit_id, event FROM review_audit WHERE at = ? ORDER BY audit_id")
          .all(NOW + 3),
      ).toEqual([
        { audit_id: "awaiting-execution", event: "invalidated" },
        { audit_id: "executing", event: "execution_uncertain" },
        { audit_id: "pending", event: "invalidated" },
      ]);
    } finally {
      reopened.close();
    }
  } finally {
    rmTemp(dir);
  }
});

it("retains a single terminal audit outcome for a completed history", () => {
  const db = openMemoryDb();
  try {
    recordDeclinedHistory(db);
    expect(() => appendReviewAudit(db, { ...request, event: "declined", at: NOW + 2 })).toThrow(
      "review audit unavailable",
    );
    expect(db.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
      { event: "requested" },
      { event: "declined" },
    ]);
  } finally {
    db.close();
  }
});

it("commits required authority-store changes together with a review audit event", () => {
  const db = openMemoryDb();
  try {
    provisionOauthDb(db);
    db.exec(
      "CREATE TABLE fixture_state (counter INTEGER NOT NULL); INSERT INTO fixture_state VALUES (0)",
    );
    const counter = () => db.prepare("SELECT counter FROM fixture_state").get();
    const update = () =>
      db.prepare("UPDATE fixture_state SET counter = counter + 1").run().changes === 1;
    appendReviewAudit(db, { ...request, event: "requested" });
    expect(() =>
      commitReviewAuditWith(db, { ...request, event: "invalidated", at: NOW + 1 }, () => {
        update();
        return false;
      }),
    ).toThrow("review audit unavailable");
    expect(counter()).toEqual({ counter: 0 });
    expect(db.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
      { event: "requested" },
    ]);
    commitReviewAuditWith(db, { ...request, event: "invalidated", at: NOW + 1 }, update);
    expect(counter()).toEqual({ counter: 1 });
    expect(() =>
      commitReviewAuditWith(db, { ...request, event: "invalidated", at: NOW + 2 }, update),
    ).toThrow("review audit unavailable");
    expect(counter()).toEqual({ counter: 1 });
    expect(db.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
      { event: "requested" },
      { event: "invalidated" },
    ]);
  } finally {
    db.close();
  }
});
