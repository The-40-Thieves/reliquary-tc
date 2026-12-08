import { expect, it, vi } from "vitest";
import {
  claimOperator,
  createSession,
  deleteSession,
  lookupSession,
} from "../src/auth/as-operator-store";
import { relyingPartyOf } from "../src/auth/as-passkey";
import { addCredential, removeCredential, takeChallenge } from "../src/auth/as-passkey-store";
import { createReviewPasskeyOptions } from "../src/auth/review-passkey-options";
import { PendingReviewStore } from "../src/auth/review-pending";
import { provisionOauthDb } from "../src/db/provision";
import type { Database } from "../src/db/types";
import { openMemoryDb } from "./helpers";

// Isolate lifecycle unit fixtures; managed-review-effect.test.ts covers the real baseline check.
vi.mock("../src/vault/review-baseline", () => ({ managedReviewBaselineMatches: () => true }));

const NOW = 1_800_000_000_000;

function operatorFixture(db: Database) {
  provisionOauthDb(db);
  const user = claimOperator(db, { username: "operator", passwordHash: "fixture", now: NOW });
  if (!user.ok) throw new Error("fixture account unavailable");
  const id = createSession(db, user.sub, NOW);
  const session = lookupSession(db, id, NOW);
  if (!session) throw new Error("fixture session unavailable");
  const rp = relyingPartyOf("https://example.invalid");
  return { user, id, session, rp };
}

type Fixture = ReturnType<typeof operatorFixture>;
type Options = () => ReturnType<typeof createReviewPasskeyOptions>;

function enrollFixture(db: Database, { user, session }: Fixture) {
  expect(
    addCredential(db, {
      credentialId: "dGVzdC1jcmVkZW50aWFs",
      sub: user.sub,
      publicKey: "fixture-public-key",
      signCount: 0,
      transports: [],
      deviceType: "singleDevice",
      backedUp: false,
      createdAt: NOW,
      session,
    }),
  ).toEqual({ ok: true });
}

function preparedFixture(operatorSub: string, callerSub: string) {
  const caller = {
    callerSub,
    clientId: "agent",
    grantId: "grant",
    vault: "main",
    resource: "https://example.invalid/mcp",
  };
  return {
    caller,
    currentCaller: () => caller,
    reviewerIsCurrent: () => true,
    operationFingerprint: "0".repeat(64),
    policyRedactions: 0,
    designationId: "designation",
    operatorSub,
    effect: {
      vaultId: "main",
      root: "/data/vault",
      rel: "agenda.md",
      before: "Before",
      after: "After",
    },
  };
}

async function expectIssuance(db: Database, fixture: Fixture, options: Options): Promise<void> {
  const { user, session, rp } = fixture;
  expect(await options()).toBeUndefined();
  enrollFixture(db, fixture);
  const first = (await options())?.options;
  const second = (await options())?.options;
  expect(first).toMatchObject({
    rpId: rp.rpID,
    userVerification: "required",
    timeout: 60_000,
    allowCredentials: [{ id: "dGVzdC1jcmVkZW50aWFs", type: "public-key" }],
  });
  expect(second?.challenge).toBeDefined();
  expect(second?.challenge).not.toBe(first?.challenge);
  expect(
    takeChallenge(db, {
      challenge: first?.challenge ?? "",
      purpose: "login",
      now: NOW,
    }),
  ).toBeUndefined();
  expect(
    await createReviewPasskeyOptions(db, rp, session, "other", NOW + 60_000, () => NOW),
  ).toBeUndefined();
  expect(
    await createReviewPasskeyOptions(db, rp, session, user.sub, NOW, () => NOW),
  ).toBeUndefined();
  expect(
    await createReviewPasskeyOptions(db, rp, session, user.sub, NOW + 900_000, () => NOW),
  ).toMatchObject({ options: { timeout: 120_000 } });
  let reads = 0;
  expect(
    await createReviewPasskeyOptions(db, rp, session, user.sub, NOW + 60_000, () =>
      reads++ === 0 ? NOW : NOW + 60_000,
    ),
  ).toBeUndefined();
}

async function requestDecisionBindings(db: Database, fixture: Fixture) {
  const { user, session, rp } = fixture;
  const store = new PendingReviewStore(db);
  const prepared = preparedFixture(user.sub, user.sub);
  const reviewId = store.add(prepared, NOW);
  if (!reviewId) throw new Error("fixture review unavailable");
  const request = (time: number) =>
    store.beginVerification(reviewId, session, "decline", rp, () => time);
  expect(await request(NOW)).toBeUndefined();
  expect(store.present(reviewId, session, NOW)).toMatchObject({
    vaultId: "main",
    path: "agenda.md",
    expiresAt: NOW + 900_000,
    before: { kind: "text", text: "Before" },
    after: { kind: "text", text: "After" },
  });
  const secondSession = lookupSession(db, createSession(db, user.sub, NOW), NOW);
  if (!secondSession) throw new Error("fixture session unavailable");
  // The same operator may continue on another current session; the last one to open it decides.
  expect(store.present(reviewId, secondSession, NOW)).toMatchObject({ expiresAt: NOW + 900_000 });
  expect(await request(NOW)).toBeUndefined();
  expect(store.listForSession(session, NOW)).toMatchObject([{ reviewId }]);
  expect(store.present(reviewId, session, NOW)).toMatchObject({ expiresAt: NOW + 900_000 });
  const issued = await request(NOW);
  expect(issued?.challenge).toBeDefined();
  // A cancelled prompt does not lock the review: a new request replaces the unused challenge.
  const replaced = await request(NOW + 1);
  expect(replaced?.challenge).toBeDefined();
  expect(replaced?.challenge).not.toBe(issued?.challenge);
  const [renewed, overlapping] = await Promise.all([
    request(NOW + 120_000),
    request(NOW + 120_000),
  ]);
  expect(overlapping).toBeUndefined();
  expect(renewed?.challenge).toBeDefined();
  expect(renewed?.challenge).not.toBe(replaced?.challenge);
  return { store, reviewId, prepared, request };
}

async function settleTerminal(
  db: Database,
  fixture: Fixture,
  bound: Awaited<ReturnType<typeof requestDecisionBindings>>,
  terminal: string,
): Promise<void> {
  const { session, rp } = fixture;
  const { store, reviewId, prepared, request } = bound;
  let clock = NOW + 240_000;
  const inFlight = store.beginVerification(reviewId, session, "decline", rp, () => clock);
  clock++;
  if (terminal === "cancelled") {
    expect(store.cancel(reviewId, prepared.currentCaller, clock)).toBe(true);
  } else {
    expect(store.invalidateDesignation("designation", clock)).toBe(1);
  }
  expect(await inFlight).toBeUndefined();
  expect(await request(clock)).toBeUndefined();
  expect(store.present(reviewId, session, clock)).toBeUndefined();
  expect(db.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
    { event: "requested" },
    { event: terminal },
  ]);
}

async function expectCredentialCapacity(db: Database, fixture: Fixture, options: Options) {
  const { user, id, session } = fixture;
  const enrollMetadata = (index: number) =>
    addCredential(db, {
      credentialId: Buffer.from(`fixture-${index}`).toString("base64url"),
      sub: user.sub,
      publicKey: "fixture-public-key",
      signCount: 0,
      transports: [],
      deviceType: "singleDevice",
      backedUp: false,
      createdAt: NOW,
      session,
    });
  for (let i = 0; i < 31; i++) expect(enrollMetadata(i)).toEqual({ ok: true });
  expect((await options())?.options.allowCredentials).toHaveLength(32);
  expect(enrollMetadata(31)).toEqual({ ok: true });
  expect(await options()).toBeUndefined();
  expect(removeCredential(db, user.sub, Buffer.from("fixture-31").toString("base64url"))).toBe(
    true,
  );
  expect(await options()).toBeDefined();
  deleteSession(db, id);
  expect(await options()).toBeUndefined();
}

it.each(["invalidated", "cancelled"])(
  "offers a fresh user-verified ceremony only to the current designated session (%s)",
  async (terminal) => {
    const db = openMemoryDb();
    try {
      const fixture = operatorFixture(db);
      const { user, session, rp } = fixture;
      const options = () =>
        createReviewPasskeyOptions(db, rp, session, user.sub, NOW + 60_000, () => NOW);
      await expectIssuance(db, fixture, options);
      const bound = await requestDecisionBindings(db, fixture);
      await settleTerminal(db, fixture, bound, terminal);
      await expectCredentialCapacity(db, fixture, options);
    } finally {
      db.close();
    }
  },
);

it("releases the review, without discarding it, when its session signs out", async () => {
  const db = openMemoryDb();
  try {
    const fixture = operatorFixture(db);
    const { user, id, session, rp } = fixture;
    enrollFixture(db, fixture);
    const store = new PendingReviewStore(db);
    const prepared = preparedFixture(user.sub, "requester");
    const reviewId = store.add(prepared, NOW);
    expect(store.add({ ...prepared, designationId: "unbound" }, NOW)).toBeDefined();
    if (!reviewId) throw new Error("fixture review unavailable");
    expect(store.present(reviewId, session, NOW)).toBeDefined();
    expect(
      await store.beginVerification(reviewId, session, "decline", rp, () => NOW),
    ).toBeDefined();
    expect(store.expire(NOW + 120_000)).toBe(0);
    deleteSession(db, id);
    expect(store.expire(NOW + 120_001)).toBe(0);
    expect(
      await store.beginVerification(reviewId, session, "decline", rp, () => NOW + 120_002),
    ).toBeUndefined();
    const next = lookupSession(db, createSession(db, user.sub, NOW + 120_002), NOW + 120_002);
    if (!next) throw new Error("fixture session unavailable");
    expect(store.present(reviewId, next, NOW + 120_003)).toBeDefined();
    expect(store.expire(NOW + 900_000)).toBe(2);
    expect(db.prepare("SELECT designation_id, event FROM review_audit ORDER BY id").all()).toEqual([
      { designation_id: "designation", event: "requested" },
      { designation_id: "unbound", event: "requested" },
      { designation_id: "designation", event: "expired" },
      { designation_id: "unbound", event: "expired" },
    ]);
  } finally {
    db.close();
  }
});
