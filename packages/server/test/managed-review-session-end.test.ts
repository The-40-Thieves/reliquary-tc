// The operator routes tell the review service when a browser session ends, so a recorded approval
// is void from sign-out on and not from the next cleanup.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it } from "vitest";
import { FolderAcl } from "../src/acl";
import { createSession, lookupSession } from "../src/auth/as-operator-store";
import { openOauthDb } from "../src/auth/oauth-db";
import { provisionCacheDb } from "../src/db/provision";
import { ToolRegistry } from "../src/mcp/registry";
import { startManagedReviewLifecycle } from "../src/runtime/managed-review-lifecycle";
import { createHttpApp } from "../src/transports/http";
import { installManagedWriteOwnership } from "../src/vault/managed-write-ownership";
import { VaultRegistry } from "../src/vault/registry";
import {
  claimViaSetup,
  csrfOf,
  get,
  Jar,
  login,
  makeOperator,
  type OperatorFixture,
  PASSWORD,
  post,
  sessionRows,
  submit,
} from "./as-operator-harness";
import { openMemoryDb } from "./helpers";
import { enrolledReviewerFixture, preparedReviewFixture } from "./review-fixture";
import { REVIEW_NOW as NOW, reviewedWriteConfig } from "./reviewed-write-fixture";
import { makeTempDir, rmTemp } from "./tmp";

const ISSUER = "https://example.invalid";
const RESET_VARIABLE = "RELIQUARY_TC_AS_RESET_TOKEN";
const DECIDED = ["requested", "approved"];
const cleanups: (() => Promise<void> | void)[] = [];
let root = "";

beforeAll(() => {
  const dir = makeTempDir("review-session-end-vault-");
  root = new VaultRegistry([{ id: "v1", path: dir }]).resolve("v1").root;
  installManagedWriteOwnership(root, () => true);
  return () => rmTemp(dir);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** An operator signed in on `jar`; `seen` is how many sessions were left each time the routes
 * said one had ended. */
async function signedIn(env: Record<string, string> = {}) {
  const seen: number[] = [];
  const box: { op?: OperatorFixture; fail?: boolean } = {};
  const op = await makeOperator({
    env,
    sessionsEnded: () => {
      seen.push(box.op ? sessionRows(box.op).length : -1);
      if (box.fail) throw new Error("review service unavailable");
    },
  });
  box.op = op;
  await claimViaSetup(op);
  const jar = new Jar();
  expect((await login(op, jar)).res.status).toBe(303);
  return { op, jar, seen, box };
}

async function signOut(op: OperatorFixture, jar: Jar, csrf?: string) {
  const page = await get(op, "/oauth/login", jar);
  return post(op, "/oauth/logout", { csrf: csrf ?? page.csrf }, jar);
}

it("tells the review service once sign-out has deleted the session, and not at sign-in", async () => {
  const { op, jar, seen } = await signedIn();
  expect(seen).toEqual([]);
  expect((await signOut(op, jar)).res.status).toBe(303);
  expect(seen).toEqual([0]);
});

it("says nothing when the sign-out is refused or there is no session to end", async () => {
  const { op, jar, seen } = await signedIn();
  expect((await signOut(op, jar, "forged")).res.status).toBe(403);
  expect((await post(op, "/oauth/logout", { csrf: "none" })).res.status).toBe(303);
  expect(seen).toEqual([]);
  expect(sessionRows(op)).toHaveLength(1);
});

it("signs out the same when the review service cannot be told", async () => {
  const { op, jar, seen, box } = await signedIn();
  box.fail = true;
  const out = await signOut(op, jar);
  expect(out.res.status).toBe(303);
  expect(out.res.headers.get("location")).toBe("/oauth/login");
  expect(seen).toEqual([0]);
  expect(sessionRows(op)).toHaveLength(0);
});

it("tells the review service once a credential reset has ended every session", async () => {
  const token = randomBytes(18).toString("hex");
  const { op, seen } = await signedIn({ [RESET_VARIABLE]: token });
  const fresh = `${PASSWORD}, changed`;
  const reset = await submit(op, "/oauth/setup", { token, password: fresh, confirm: fresh });
  expect(reset.res.status).toBeLessThan(400);
  expect(seen).toEqual([0]);
});

/** The real review lifecycle behind the real HTTP app, with one admitted review of one note. */
async function served() {
  const dir = makeTempDir("review-session-end-");
  cleanups.push(() => rmTemp(dir));
  const cfg = reviewedWriteConfig(dir, { id: "v1", root });
  const opened = await openOauthDb(cfg);
  cleanups.push(() => opened.close());
  const reviewer = await enrolledReviewerFixture(opened.db, NOW);
  const clock = { now: NOW };
  const lifecycle = startManagedReviewLifecycle(opened.db, root, () => clock.now);
  cleanups.push(() => lifecycle.close());
  const cache = openMemoryDb();
  provisionCacheDb(cache);
  cleanups.push(() => cache.close());
  const http = createHttpApp({
    name: "review-test",
    version: "test",
    registry: new ToolRegistry({ rootResolver: () => undefined }),
    auth: cfg.auth,
    db: cache,
    oauthDb: opened.db,
    vaultId: "v1",
    acl: new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] }),
    operator: { sessionsEnded: lifecycle.sweep },
  });
  cleanups.push(() => http.close());
  writeFileSync(join(root, "agenda.md"), "# Meeting agenda\n");
  const effect = {
    vaultId: "v1",
    root,
    rel: "agenda.md",
    before: "# Meeting agenda\n",
    after: "# Revised agenda\n",
  };
  const prepared = preparedReviewFixture(effect, reviewer.user.sub);
  const reviewId = lifecycle.store.admit(prepared, NOW)?.reviewId ?? "";
  expect(lifecycle.store.present(reviewId, reviewer.session, NOW)).toBeDefined();
  const history = () =>
    (
      opened.db.prepare("SELECT event FROM review_audit ORDER BY id").all() as { event: string }[]
    ).map((row) => row.event);
  return { ...reviewer, db: opened.db, lifecycle, app: http.app, reviewId, history, clock };
}

type Served = Awaited<ReturnType<typeof served>>;

async function approve(s: Served): Promise<void> {
  const { store } = s.lifecycle;
  const options = await store.beginVerification(s.reviewId, s.session, "approve", s.rp, () => NOW);
  if (!options) throw new Error("fixture ceremony unavailable");
  const assertion = s.authenticator.assert(options);
  expect(await store.finishApproval(s.reviewId, s.session, assertion, () => NOW)).toBe(true);
}

/** Sign the reviewer's browser out through the mounted routes. */
async function signOutOver(s: Served): Promise<number> {
  const headers = { host: "example.invalid", cookie: `__Host-otc_as=${s.sessionId}` };
  const page = await s.app.request(`${ISSUER}/oauth/login`, { headers });
  const res = await s.app.request(`${ISSUER}/oauth/logout`, {
    method: "POST",
    headers: {
      ...headers,
      origin: ISSUER,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ csrf: csrfOf(await page.text()) }).toString(),
  });
  return res.status;
}

it("voids a recorded approval when its reviewer signs out, without waiting for the cleanup", async () => {
  const s = await served();
  await approve(s);
  expect(s.history()).toEqual(DECIDED);
  expect(await signOutOver(s)).toBe(303);
  expect(s.history()).toEqual([...DECIDED, "invalidated"]);
});

it("releases an undecided review at sign-out and keeps it for the reviewer's next session", async () => {
  const s = await served();
  expect(await signOutOver(s)).toBe(303);
  expect(s.history()).toEqual(["requested"]);
  const { store } = s.lifecycle;
  expect(await store.beginVerification(s.reviewId, s.session, "approve", s.rp, () => NOW)).toBe(
    undefined,
  );
  const next = lookupSession(s.db, createSession(s.db, s.user.sub, NOW), NOW);
  if (!next) throw new Error("fixture session unavailable");
  expect(store.listForSession(next, NOW).map((row) => row.reviewId)).toEqual([s.reviewId]);
});

it("sweeps nothing once the review service has closed", async () => {
  const s = await served();
  await approve(s);
  s.lifecycle.close();
  const closed = s.history();
  expect(() => s.lifecycle.sweep()).not.toThrow();
  expect(s.history()).toEqual(closed);
});
