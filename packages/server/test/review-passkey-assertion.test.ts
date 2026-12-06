import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { expect, it, vi } from "vitest";
import { FolderAcl } from "../src/acl";
import { claimOperator, createSession, lookupSession } from "../src/auth/as-operator-store";
import {
  parseRegistrationBody,
  registrationOptions,
  relyingPartyOf,
  verifyRegistration,
} from "../src/auth/as-passkey";
import { addCredential, findCredential, removeCredential } from "../src/auth/as-passkey-store";
import { appendReviewAudit, commitReviewAuditWith } from "../src/auth/review-audit";
import {
  advanceReviewCredentialCounter,
  verifyReviewPasskeyAssertion,
} from "../src/auth/review-passkey-assertion";
import { createReviewPasskeyOptions } from "../src/auth/review-passkey-options";
import { PendingReviewStore } from "../src/auth/review-pending";
import { provisionCacheDb, provisionOauthDb } from "../src/db/provision";
import type { Database } from "../src/db/types";
import { ToolRegistry } from "../src/mcp/registry";
import { createHttpApp, type HttpApp } from "../src/transports/http";
import { openMemoryDb } from "./helpers";
import { preparedReviewFixture } from "./review-fixture";
import { VirtualAuthenticator } from "./webauthn-authenticator";

// Isolate lifecycle unit fixtures; managed-review-effect.test.ts covers the real baseline check.
vi.mock("../src/vault/review-baseline", () => ({ managedReviewBaselineMatches: () => true }));

type Rp = ReturnType<typeof relyingPartyOf>;
type Verified = Parameters<typeof advanceReviewCredentialCounter>[1];
type Session = Parameters<typeof advanceReviewCredentialCounter>[2];
type Choice = "approve" | "decline";
type Stage = "options" | "finish";

const TOKEN_PATTERNS = {
  approve: {
    options: /data-approve-options="([A-Za-z0-9_-]{43})"/,
    finish: /data-approve-finish="([A-Za-z0-9_-]{43})"/,
  },
  decline: {
    options: /data-decline-options="([A-Za-z0-9_-]{43})"/,
    finish: /data-decline-finish="([A-Za-z0-9_-]{43})"/,
  },
} as const;

async function enrolledFixture(db: Database, now: number) {
  provisionOauthDb(db);
  const user = claimOperator(db, { username: "operator", passwordHash: "fixture", now });
  if (!user.ok) throw new Error("fixture account unavailable");
  const sessionId = createSession(db, user.sub, now);
  const session = lookupSession(db, sessionId, now);
  if (!session) throw new Error("fixture session unavailable");
  const rp = relyingPartyOf("https://example.invalid");
  const authenticator = new VirtualAuthenticator(rp.origin, rp.rpID);
  const enrollment = await registrationOptions(rp, { sub: user.sub, username: "operator" }, []);
  const body = parseRegistrationBody(authenticator.register(enrollment));
  if (!body) throw new Error("fixture enrollment unavailable");
  const credential = await verifyRegistration(rp, body, enrollment.challenge);
  expect(addCredential(db, { ...credential, sub: user.sub, createdAt: now, session })).toEqual({
    ok: true,
  });
  return { user, sessionId, session, rp, authenticator, credential };
}

function expectCommitOrdering(
  db: Database,
  verified: Verified,
  session: Session,
  credentialId: string,
  expiresAt: number,
  now: number,
): void {
  const history = { auditId: "fixture-history", designationId: "fixture-designation", at: now };
  const event = { ...history, event: "invalidated" as const };
  const advance = () => advanceReviewCredentialCounter(db, verified, session, now);
  expect(() => commitReviewAuditWith(db, event, advance)).toThrow("review audit unavailable");
  expect(findCredential(db, credentialId)?.signCount).toBe(0);
  appendReviewAudit(db, { ...history, event: "requested" });
  expect(() =>
    commitReviewAuditWith(db, event, () =>
      advanceReviewCredentialCounter(db, verified, session, expiresAt),
    ),
  ).toThrow("review audit unavailable");
  expect(findCredential(db, credentialId)?.signCount).toBe(0);
  commitReviewAuditWith(db, event, advance);
  expect(findCredential(db, credentialId)?.signCount).toBe(1);
  expect(db.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
    { event: "requested" },
    { event: "invalidated" },
  ]);
}

it("verifies an ordinary cryptographic assertion against the bound current credential without recording a decision", async () => {
  const db = openMemoryDb();
  const now = 1_800_000_000_000;
  try {
    const { user, session, rp, authenticator, credential } = await enrolledFixture(db, now);
    const generated = await createReviewPasskeyOptions(
      db,
      rp,
      session,
      user.sub,
      now + 60_000,
      () => now,
    );
    if (!generated) throw new Error("fixture ceremony unavailable");
    const binding = {
      challenge: generated.options.challenge,
      session,
      rp,
      credentialIds: [credential.credentialId],
      expiresAt: generated.expiresAt,
    };
    const assertion = authenticator.assert(generated.options);
    const verified = await verifyReviewPasskeyAssertion(db, binding, session, assertion, () => now);
    expect(verified).toBeDefined();
    expect(verified?.newCounter).toBe(1);
    expect(findCredential(db, credential.credentialId)?.signCount).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM review_audit").get()).toEqual({ n: 0 });
    expect(
      await verifyReviewPasskeyAssertion(db, binding, session, assertion, () => binding.expiresAt),
    ).toBeUndefined();
    let observations = 0;
    expect(
      await verifyReviewPasskeyAssertion(db, binding, session, assertion, () =>
        observations++ === 0 ? now : binding.expiresAt,
      ),
    ).toBeUndefined();
    if (!verified) throw new Error("fixture assertion unavailable");
    expectCommitOrdering(db, verified, session, credential.credentialId, binding.expiresAt, now);
    expect(removeCredential(db, user.sub, credential.credentialId)).toBe(true);
    expect(
      await verifyReviewPasskeyAssertion(db, binding, session, assertion, () => now),
    ).toBeUndefined();
  } finally {
    db.close();
  }
});

async function decisionFixture(db: Database, now: number) {
  const enrolled = await enrolledFixture(db, now);
  const store = new PendingReviewStore(db);
  const fixture = preparedReviewFixture(
    { vaultId: "main", root: "/data/vault", rel: "agenda.md", before: "Before", after: "After" },
    enrolled.user.sub,
    "fixture-designation",
  );
  const caller = { ...fixture.caller, callerSub: enrolled.user.sub };
  const prepared = { ...fixture, caller, currentCaller: () => caller };
  const reviewId = store.add(prepared, now);
  if (!reviewId) throw new Error("fixture review unavailable");
  return { ...enrolled, store, prepared, reviewId };
}

function expectRepeatAdmission(
  store: PendingReviewStore,
  prepared: Awaited<ReturnType<typeof decisionFixture>>["prepared"],
  reviewId: string,
  decidedAt: number,
): void {
  expect(store.add(prepared, decidedAt + 1)).toBeUndefined();
  expect(
    store.add({ ...prepared, effect: { ...prepared.effect, rel: "minutes.md" } }, decidedAt + 1),
  ).toBeDefined();
  expect(store.add(prepared, decidedAt + 119_999)).toBeUndefined();
  expect(store.status(reviewId, prepared.currentCaller, decidedAt + 119_999)).toEqual({
    state: "declined",
    recordedAt: decidedAt,
  });
  const fresh = store.add(prepared, decidedAt + 120_000);
  expect(fresh).toBeDefined();
  expect(fresh).not.toBe(reviewId);
  expect(store.status(reviewId, prepared.currentCaller, decidedAt + 120_000)).toBeUndefined();
}

it.each([0, 899_999])(
  "records a terminal decline and bounds repeat admission (delay %s)",
  async (delay) => {
    const db = openMemoryDb();
    const now = 1_800_000_000_000;
    try {
      const { session, rp, authenticator, credential, store, prepared, reviewId } =
        await decisionFixture(db, now);
      expect(store.present(reviewId, session, now)).toBeDefined();
      const initial = await store.beginVerification(reviewId, session, "decline", rp, () => now);
      expect(initial).toBeDefined();
      expect(await store.finishDecline(reviewId, session, null, () => now)).toBe(false);
      expect(findCredential(db, credential.credentialId)?.signCount).toBe(0);
      expect(db.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
        { event: "requested" },
      ]);
      const decidedAt = now + delay;
      const options = await store.beginVerification(
        reviewId,
        session,
        "decline",
        rp,
        () => decidedAt,
      );
      if (!options) throw new Error("fixture ceremony unavailable");
      expect(options.challenge).not.toBe(initial?.challenge);
      const assertion = authenticator.assert(options);
      const results = await Promise.all([
        store.finishDecline(reviewId, session, assertion, () => decidedAt),
        store.finishDecline(reviewId, session, assertion, () => decidedAt),
      ]);
      expect(results).toEqual([true, false]);
      expect(findCredential(db, credential.credentialId)?.signCount).toBe(1);
      expect(
        await store.beginVerification(reviewId, session, "decline", rp, () => decidedAt),
      ).toBeUndefined();
      expect(db.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
        { event: "requested" },
        { event: "declined" },
      ]);
      expectRepeatAdmission(store, prepared, reviewId, decidedAt);
    } finally {
      db.close();
    }
  },
);

function mountComposition(cache: Database, db: Database, rp: Rp, store: PendingReviewStore) {
  return createHttpApp({
    name: "review-fixture",
    version: "test",
    registry: new ToolRegistry({ rootResolver: () => undefined }),
    auth: ServerConfigSchema.shape.auth.parse({
      mode: "jwt",
      requireJti: true,
      resource: `${rp.origin}/mcp`,
      as: { enabled: true, issuer: rp.origin },
    }),
    db: cache,
    oauthDb: db,
    vaultId: "main",
    acl: new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] }),
    privateReviewBrowser: { store, active: () => true },
  });
}

async function expectInbox(
  app: HttpApp["app"],
  rp: Rp,
  headers: Record<string, string>,
  reviewId: string,
): Promise<string> {
  const inbox = await app.request(`${rp.origin}/oauth/review`, { headers });
  expect(inbox.status).toBe(200);
  expect(inbox.headers.get("cache-control")).toBe("no-store");
  expect((await app.request(`${rp.origin}/oauth/review`)).status).toBe(404);
  const list = await inbox.text();
  expect(list).toContain("agenda.md");
  expect(list).not.toContain("Before");
  expect(list).not.toContain("After");
  expect(list).not.toContain(`/${reviewId}`);
  const csrf = /name="csrf" value="([A-Za-z0-9_-]{43})"/.exec(list)?.[1];
  if (!csrf) throw new Error("fixture form unavailable");
  return csrf;
}

async function expectPresented(
  app: HttpApp["app"],
  rp: Rp,
  headers: Record<string, string>,
  reviewId: string,
  csrf: string,
  db: Database,
): Promise<string> {
  const present = (body: URLSearchParams) =>
    app.request(`${rp.origin}/oauth/review/present`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
      body,
    });
  expect(
    (await present(new URLSearchParams({ review: reviewId, csrf: "a".repeat(1024) }))).status,
  ).toBe(413);
  const page = await present(new URLSearchParams({ review: reviewId, csrf }));
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("Before");
  expect(html).toContain("After");
  expect(db.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
    { event: "requested" },
  ]);
  return html;
}

async function expectDecision(
  app: HttpApp["app"],
  rp: Rp,
  headers: Record<string, string>,
  reviewId: string,
  choice: Choice,
  html: string,
  authenticator: VirtualAuthenticator,
  db: Database,
): Promise<void> {
  const token = (stage: Stage) => {
    const value = TOKEN_PATTERNS[choice][stage].exec(html)?.[1];
    if (!value) throw new Error("fixture decision token unavailable");
    return value;
  };
  expect((await app.request(`${rp.origin}/oauth/assets/review.js`, { headers })).status).toBe(200);
  expect(
    (await app.request(`${rp.origin}/oauth/review.css`, { headers })).headers.get("content-type"),
  ).toContain("text/css");
  const request = (stage: Stage, body: unknown, padding = "") =>
    app.request(`${rp.origin}/oauth/review/${choice}/${stage}`, {
      method: "POST",
      headers: { ...headers, "x-review-csrf": token(stage), "x-review-handle": reviewId },
      body: JSON.stringify(body) + padding,
    });
  expect((await request("options", { note: "a".repeat(65_536) })).status).toBe(413);
  const optionsResponse = await request("options", {}, " ".repeat(20 * 1024));
  expect(optionsResponse.status).toBe(200);
  expect(optionsResponse.headers.get("cache-control")).toBe("no-store");
  const options = (await optionsResponse.json()) as Parameters<typeof authenticator.assert>[0];
  expect(options.userVerification).toBe("required");
  const finished = await request("finish", { response: authenticator.assert(options) });
  expect(finished.status).toBe(200);
  const state = choice === "approve" ? "approved" : "declined";
  expect(await finished.json()).toEqual({ state });
  expect(db.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
    { event: "requested" },
    { event: state },
  ]);
  for (let i = 0; i < 5; i++) expect((await request("options", {})).status).toBe(404);
  expect((await request("options", {})).status).toBe(429);
  const remaining = await app.request(`${rp.origin}/oauth/review`, { headers });
  expect(await remaining.text()).not.toContain("agenda.md");
}

it.each(["approve", "decline"] as const)(
  "records a private %s decision through the bounded HTTP composition",
  async (choice) => {
    const db = openMemoryDb();
    const now = Date.now();
    const cache = openMemoryDb();
    let handle: HttpApp | undefined;
    try {
      provisionCacheDb(cache);
      const { sessionId, rp, authenticator, store, reviewId } = await decisionFixture(db, now);
      handle = mountComposition(cache, db, rp, store);
      const app = handle.app;
      const headers = {
        host: new URL(rp.origin).host,
        cookie: `__Host-otc_as=${sessionId}`,
        origin: rp.origin,
        "content-type": "application/json",
      };
      const csrf = await expectInbox(app, rp, headers, reviewId);
      const html = await expectPresented(app, rp, headers, reviewId, csrf, db);
      await expectDecision(app, rp, headers, reviewId, choice, html, authenticator, db);
    } finally {
      await handle?.close();
      cache.close();
      db.close();
    }
  },
);

it.each([0, 899_999])(
  "records a verified decision without executing and expires it (delay %s)",
  async (delay) => {
    const db = openMemoryDb();
    const now = 1_800_000_000_000;
    try {
      const { session, rp, authenticator, credential, store, prepared, reviewId } =
        await decisionFixture(db, now);
      const at = now + delay;
      expect(store.present(reviewId, session, at)).toBeDefined();
      const options = await store.beginVerification(reviewId, session, "approve", rp, () => at);
      if (!options) throw new Error("fixture ceremony unavailable");
      expect(
        await store.finishApproval(reviewId, session, authenticator.assert(options), () => at),
      ).toBe(true);
      expect(findCredential(db, credential.credentialId)?.signCount).toBe(1);
      expect(store.add(prepared, at)).toBe(reviewId);
      expect(store.present(reviewId, session, at)).toBeUndefined();
      expect(
        await store.beginVerification(reviewId, session, "approve", rp, () => at),
      ).toBeUndefined();
      const deadline = Math.min(now + 900_000, at + 120_000);
      expect(store.status(reviewId, prepared.currentCaller, at)).toEqual({
        state: "approved",
        expiresAt: deadline,
      });
      expect(store.expire(deadline - 1)).toBe(0);
      expect(store.expire(deadline)).toBe(1);
      expect(db.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
        { event: "requested" },
        { event: "approved" },
        { event: "expired" },
      ]);
    } finally {
      db.close();
    }
  },
);
