import { expect, it, vi } from "vitest";
import { createSession, lookupSession } from "../src/auth/as-operator-store";
import { PendingReviewStore } from "../src/auth/review-pending";
import { copyPrepared } from "../src/auth/review-prepared";
import { provisionOauthDb } from "../src/db/provision";
import { openMemoryDb } from "./helpers";

// Isolate lifecycle unit fixtures; managed-review-effect.test.ts covers the real baseline check.
vi.mock("../src/vault/review-baseline", () => ({ managedReviewBaselineMatches: () => true }));

const NOW = 1_800_000_000_000;
const LIFETIME = 15 * 60_000;

function pendingFixture() {
  const db = openMemoryDb();
  provisionOauthDb(db);
  return { db, store: new PendingReviewStore(db) };
}

function auditEvents(db: ReturnType<typeof openMemoryDb>) {
  return (
    db.prepare("SELECT event FROM review_audit ORDER BY id").all() as { event: string }[]
  ).map((row) => row.event);
}

function prepared(callerSub = "requester", vault = "main", rel = "agenda.md") {
  const caller = {
    callerSub,
    clientId: "client",
    grantId: "grant",
    vault,
    resource: "https://example.invalid/mcp",
  };
  return {
    caller,
    currentCaller: () => caller,
    reviewerIsCurrent: () => true,
    designationId: "designation",
    operatorSub: "operator",
    operationFingerprint: "0".repeat(64),
    policyRedactions: 0,
    effect: { vaultId: vault, root: "/data/vault", rel, before: "Before\n", after: "After\n" },
  };
}

/** A current browser session of the account the fixture reviews name as operator. */
function operatorSession(db: ReturnType<typeof openMemoryDb>) {
  db.prepare(
    "INSERT INTO users (sub, username, password_hash, created_at) VALUES ('operator', 'operator', 'fixture', ?)",
  ).run(NOW);
  const session = lookupSession(db, createSession(db, "operator", NOW), NOW);
  if (!session) throw new Error("fixture session unavailable");
  return session;
}

function admitted(store: PendingReviewStore, data = prepared()) {
  const id = store.add(data, NOW);
  if (!id) throw new Error("fixture review unavailable");
  return { id, data };
}

it("bounds private pending review admission per authenticated requester and expires at the deadline", () => {
  const { db, store } = pendingFixture();
  try {
    for (let i = 0; i < 3; i++)
      expect(store.add(prepared("requester", "main", `${i}.md`), NOW)).toBeDefined();
    expect(store.add(prepared("requester", "main", "fourth.md"), NOW)).toBeUndefined();
    expect(store.expire(NOW + LIFETIME - 1)).toBe(0);
    expect(store.expire(NOW + LIFETIME)).toBe(3);
    expect(store.add(prepared(), NOW + LIFETIME)).toBeDefined();
    expect(
      db
        .prepare("SELECT event, COUNT(*) AS n FROM review_audit GROUP BY event ORDER BY event")
        .all(),
    ).toEqual([
      { event: "expired", n: 3 },
      { event: "requested", n: 4 },
    ]);
  } finally {
    db.close();
  }
});

it("bounds whole-vault and process admission with maximum-sized complete text", () => {
  const { db, store } = pendingFixture();
  try {
    for (let vault = 0; vault < 5; vault++) {
      for (let i = 0; i < 10; i++) {
        const data = prepared(`caller-${vault}-${i}`, `vault-${vault}`);
        data.effect.before = "a".repeat(32 * 1024 - 5) + String(vault * 10 + i).padStart(5, "0");
        data.effect.after = "b".repeat(32 * 1024 - 5) + String(vault * 10 + i).padStart(5, "0");
        expect(store.add(data, NOW)).toBeDefined();
      }
      expect(store.add(prepared(`another-${vault}`, `vault-${vault}`), NOW)).toBeUndefined();
    }
    expect(store.add(prepared("new-caller", "new-vault"), NOW)).toBeUndefined();
    expect(store.expire(NOW + LIFETIME)).toBe(50);
  } finally {
    db.close();
  }
});

it("coalesces identical outstanding comparisons without renewing the original deadline", () => {
  const { db, store } = pendingFixture();
  try {
    const first = store.add(prepared(), NOW);
    if (!first) throw new Error("fixture review unavailable");
    expect(store.status(first, prepared().currentCaller, NOW)).toEqual({
      state: "pending",
      expiresAt: NOW + LIFETIME,
    });
    for (let i = 1; i <= 5; i++) expect(store.add(prepared(), NOW + i)).toBe(first);
    expect(store.add(prepared("requester", "main", "minutes.md"), NOW + 5)).toBeDefined();
    expect(store.add(prepared("requester", "main", "summary.md"), NOW + 5)).toBeDefined();
    expect(store.add(prepared(), NOW + LIFETIME - 1)).toBe(first);
    expect(store.expire(NOW + LIFETIME)).toBe(1);
    expect(store.status(first, prepared().currentCaller, NOW + LIFETIME)).toEqual({
      state: "expired",
      recordedAt: NOW + LIFETIME,
    });
    expect(
      db
        .prepare("SELECT event, COUNT(*) AS n FROM review_audit GROUP BY event ORDER BY event")
        .all(),
    ).toEqual([
      { event: "expired", n: 1 },
      { event: "requested", n: 3 },
    ]);
  } finally {
    db.close();
  }
});

it.each(["cancelled", "invalidated", "expired"] as const)(
  "retains bounded %s status for the original authenticated requester",
  (state) => {
    const { db, store } = pendingFixture();
    try {
      const request = prepared();
      const id = store.add(request, NOW);
      if (!id) throw new Error("fixture review unavailable");
      const at = NOW + (state === "expired" ? LIFETIME : 1);
      if (state === "cancelled") expect(store.cancel(id, request.currentCaller, at)).toBe(true);
      if (state === "invalidated") expect(store.invalidateNote(request.effect, at)).toBe(1);
      const expected = { state, recordedAt: at };
      expect(store.status(id, request.currentCaller, at)).toEqual(expected);
      expect(store.status(id, () => undefined, at)).toBeUndefined();
      expect(store.status(id, prepared("another").currentCaller, at)).toBeUndefined();
      expect(store.status(id, request.currentCaller, at + 119_999)).toEqual(expected);
      expect(store.status(id, request.currentCaller, at + 120_000)).toBeUndefined();
      expect(auditEvents(db)).toEqual(["requested", state]);
    } finally {
      db.close();
    }
  },
);

it("retains terminal metadata across two full admission windows without renewing it", () => {
  const { db, store } = pendingFixture();
  try {
    const entries: {
      id: string;
      caller: ReturnType<typeof prepared>["currentCaller"];
      state: string;
    }[] = [];
    for (const round of [0, 1]) {
      const at = NOW + round * LIFETIME;
      for (let i = 0; i < 50; i++) {
        const data = prepared(`caller-${i}`, `vault-${Math.floor(i / 10)}`);
        const id = store.add(data, at);
        if (!id) throw new Error("fixture review unavailable");
        entries.push({ id, caller: data.currentCaller, state: round ? "invalidated" : "expired" });
      }
    }
    expect(store.invalidateAll(NOW + LIFETIME)).toBe(50);
    expect(entries).toHaveLength(100);
    for (const entry of entries)
      expect(store.status(entry.id, entry.caller, NOW + LIFETIME + 119_999)).toEqual({
        state: entry.state,
        recordedAt: NOW + LIFETIME,
      });
    for (const entry of entries)
      expect(store.status(entry.id, entry.caller, NOW + LIFETIME + 120_000)).toBeUndefined();
  } finally {
    db.close();
  }
});

it("keeps distinct before and after text in separate pending comparisons", () => {
  const { db, store } = pendingFixture();
  try {
    const original = prepared();
    const first = store.add(original, NOW);
    const second = store.add(
      { ...original, effect: { ...original.effect, after: "Updated proposal\n" } },
      NOW,
    );
    const third = store.add(
      { ...original, effect: { ...original.effect, before: "Updated baseline\n" } },
      NOW,
    );
    expect([first, second, third].every(Boolean)).toBe(true);
    expect(new Set([first, second, third]).size).toBe(3);
    expect(store.expire(NOW + LIFETIME)).toBe(3);
  } finally {
    db.close();
  }
});

it("does not admit incomplete text or create a pending review without durable audit storage", () => {
  const db = openMemoryDb();
  let closed = false;
  try {
    provisionOauthDb(db);
    const store = new PendingReviewStore(db);
    const data = prepared();
    data.effect.after = "x".repeat(32 * 1024 + 1);
    expect(store.add(data, NOW)).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) AS n FROM review_audit").get()).toEqual({ n: 0 });
    expect(store.add(prepared(), NOW)).toBeDefined();
    db.close();
    closed = true;
    expect(store.add(prepared(), NOW)).toBeUndefined();
    expect(() => store.expire(NOW + LIFETIME)).toThrow("review audit unavailable");
    expect(store.expire(NOW + LIFETIME)).toBe(0);
  } finally {
    if (!closed) db.close();
  }
});

it("invalidates pending data on explicit service shutdown without restoring it", () => {
  const { db, store } = pendingFixture();
  try {
    expect(store.add(prepared(), NOW)).toBeDefined();
    expect(store.close(NOW + 1)).toBe(1);
    expect(store.close(NOW + 2)).toBe(0);
    expect(store.expire(NOW + LIFETIME)).toBe(0);
    expect(store.add(prepared(), NOW + LIFETIME)).toBeUndefined();
    expect(auditEvents(db)).toEqual(["requested", "invalidated"]);
  } finally {
    db.close();
  }
});

it("records explicit requester cancellation once and preserves unrelated pending work", () => {
  const { db, store } = pendingFixture();
  try {
    const request = prepared();
    const id = store.add(request, NOW);
    if (!id) throw new Error("fixture review unavailable");
    expect(store.add(prepared("other"), NOW)).toBeDefined();
    expect(store.cancel(id, request.currentCaller, NOW + 1)).toBe(true);
    expect(store.cancel(id, request.currentCaller, NOW + 2)).toBe(false);
    expect(store.expire(NOW + LIFETIME)).toBe(1);
    expect(auditEvents(db)).toEqual(["requested", "requested", "cancelled", "expired"]);
  } finally {
    db.close();
  }
});

it("neither discards nor extends a pending review if the service clock moves backwards", () => {
  const { db, store } = pendingFixture();
  try {
    const { id, data } = admitted(store);
    expect(store.expire(NOW + 1)).toBe(0);
    expect(store.add(prepared(), NOW)).toBe(id);
    expect(store.invalidateNote({ ...data.effect, rel: "other.md" }, NOW)).toBe(0);
    expect(store.status(id, data.currentCaller, NOW)).toEqual({
      state: "pending",
      expiresAt: NOW + LIFETIME,
    });
    expect(store.expire(NOW + LIFETIME)).toBe(1);
    expect(auditEvents(db)).toEqual(["requested", "expired"]);
  } finally {
    db.close();
  }
});

it("rechecks only the review a requester asks about, leaving the full sweep to cleanup", () => {
  const { db, store } = pendingFixture();
  try {
    const first = prepared("requester", "main", "first.md");
    const other = {
      ...prepared("another", "main", "other.md"),
      reviewerIsCurrent: vi.fn(() => true),
    };
    const id = store.add(first, NOW);
    expect(store.add(other, NOW)).toBeDefined();
    if (!id) throw new Error("fixture review unavailable");
    other.reviewerIsCurrent.mockClear();
    expect(store.status(id, first.currentCaller, NOW + 1)).toMatchObject({ state: "pending" });
    expect(other.reviewerIsCurrent).not.toHaveBeenCalled();
    expect(store.expire(NOW + 2)).toBe(0);
    expect(other.reviewerIsCurrent).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
  }
});

it("does not reconstruct terminal status from a durable audit after store shutdown", () => {
  const { db, store } = pendingFixture();
  try {
    const { id, data } = admitted(store);
    expect(store.cancel(id, data.currentCaller, NOW + 1)).toBe(true);
    expect(store.status(id, data.currentCaller, NOW + 1)).toBeDefined();
    store.close(NOW + 2);
    expect(store.status(id, data.currentCaller, NOW + 3)).toBeUndefined();
    expect(new PendingReviewStore(db).status(id, data.currentCaller, NOW + 3)).toBeUndefined();
    expect(auditEvents(db)).toEqual(["requested", "cancelled"]);
  } finally {
    db.close();
  }
});

it("retains the requester admission budget after pending data is invalidated", () => {
  const { db, store } = pendingFixture();
  try {
    for (let i = 0; i < 3; i++) {
      expect(store.add(prepared("requester", "main", `${i}.md`), NOW)).toBeDefined();
      expect(store.invalidateAll(NOW)).toBe(1);
    }
    expect(store.add(prepared(), NOW + LIFETIME - 1)).toBeUndefined();
    expect(store.add(prepared("another"), NOW + LIFETIME - 1)).toBeDefined();
    expect(store.add(prepared(), NOW + LIFETIME)).toBeDefined();
    expect(
      db.prepare("SELECT COUNT(*) AS n FROM review_audit WHERE event = 'requested'").get(),
    ).toEqual({ n: 5 });
  } finally {
    db.close();
  }
});

it("bounds whole-vault and process admission after invalidation frees pending bodies", () => {
  const { db, store } = pendingFixture();
  try {
    for (let vault = 0; vault < 5; vault++) {
      for (let i = 0; i < 10; i++) {
        expect(store.add(prepared(`caller-${vault}-${i}`, `vault-${vault}`), NOW)).toBeDefined();
        expect(store.invalidateAll(NOW)).toBe(1);
      }
      expect(store.add(prepared(`another-${vault}`, `vault-${vault}`), NOW)).toBeUndefined();
    }
    expect(store.add(prepared("new-caller", "new-vault"), NOW + LIFETIME - 1)).toBeUndefined();
    expect(store.add(prepared("new-caller", "new-vault"), NOW + LIFETIME)).toBeDefined();
  } finally {
    db.close();
  }
});

it("invalidates only the pending records of a withdrawn reviewer designation", () => {
  const { db, store } = pendingFixture();
  try {
    expect(store.add(prepared(), NOW)).toBeDefined();
    expect(
      store.add({ ...prepared("another"), designationId: "another-designation" }, NOW),
    ).toBeDefined();
    expect(store.invalidateDesignation("designation", NOW + 1)).toBe(1);
    expect(store.invalidateDesignation("designation", NOW + 1)).toBe(0);
    expect(store.expire(NOW + LIFETIME)).toBe(1);
    expect(db.prepare("SELECT designation_id, event FROM review_audit ORDER BY id").all()).toEqual([
      { designation_id: "designation", event: "requested" },
      { designation_id: "another-designation", event: "requested" },
      { designation_id: "designation", event: "invalidated" },
      { designation_id: "another-designation", event: "expired" },
    ]);
  } finally {
    db.close();
  }
});

it("discards pending reviews involving a withdrawn account in either role", () => {
  const { db, store } = pendingFixture();
  try {
    expect(store.add(prepared("account"), NOW)).toBeDefined();
    expect(store.add({ ...prepared("other"), operatorSub: "account" }, NOW)).toBeDefined();
    expect(store.add(prepared("unrelated"), NOW)).toBeDefined();
    expect(store.invalidateAccount("account", NOW + 1)).toBe(2);
    expect(store.invalidateAccount("account", NOW + 1)).toBe(0);
    expect(store.expire(NOW + LIFETIME)).toBe(1);
    expect(auditEvents(db)).toEqual([
      "requested",
      "requested",
      "requested",
      "invalidated",
      "invalidated",
      "expired",
    ]);
  } finally {
    db.close();
  }
});

it("invalidates pending comparisons for a changed note without disturbing unrelated notes", () => {
  const { db, store } = pendingFixture();
  try {
    expect(store.add(prepared("first"), NOW)).toBeDefined();
    expect(store.add(prepared("second"), NOW)).toBeDefined();
    expect(store.add(prepared("other", "main", "minutes.md"), NOW)).toBeDefined();
    expect(store.add(prepared("other-vault", "scratch"), NOW)).toBeDefined();
    const otherRoot = prepared("other-root");
    expect(
      store.add({ ...otherRoot, effect: { ...otherRoot.effect, root: "/data/other" } }, NOW),
    ).toBeDefined();
    const target = { vaultId: "main", root: "/data/vault", rel: "agenda.md" };
    expect(store.invalidateNote(target, NOW + 1)).toBe(2);
    expect(store.invalidateNote(target, NOW + 2)).toBe(0);
    expect(store.expire(NOW + LIFETIME)).toBe(3);
    expect(auditEvents(db)).toEqual([
      "requested",
      "requested",
      "requested",
      "requested",
      "requested",
      "invalidated",
      "invalidated",
      "expired",
      "expired",
      "expired",
    ]);
  } finally {
    db.close();
  }
});

it.each([-1, 1.5, Number.NaN, 2 ** 53, "2", undefined])(
  "refuses a prepared review whose policy redaction count is %s",
  (count) => {
    const { db, store } = pendingFixture();
    try {
      const bad = { ...prepared(), policyRedactions: count as number };
      expect(copyPrepared(bad)).toBeUndefined();
      expect(store.add(bad, NOW)).toBeUndefined();
      expect(auditEvents(db)).toEqual([]);
    } finally {
      db.close();
    }
  },
);

it("keeps the policy redaction count of a prepared review and shows it with the comparison", () => {
  const { db, store } = pendingFixture();
  try {
    const copy = copyPrepared({ ...prepared(), policyRedactions: 3 });
    expect(copy?.policyRedactions).toBe(3);
    expect(Object.isFrozen(copy)).toBe(true);
    const session = operatorSession(db);
    const id = store.add({ ...prepared(), policyRedactions: 3 }, NOW);
    expect(store.present(id ?? "", session, NOW)).toMatchObject({ policyRedactions: 3 });
    expect(store.listForSession(session, NOW)).toEqual([
      {
        reviewId: id,
        createdAt: NOW,
        expiresAt: NOW + LIFETIME,
        vaultId: "main",
        path: "agenda.md",
      },
    ]);
  } finally {
    db.close();
  }
});
