import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { Hono } from "hono";
import { expect, it, vi } from "vitest";
import { claimOperator, createSession, deleteSession } from "../src/auth/as-operator-store";
import { createAsBrowser } from "../src/auth/as-session";
import { PendingReviewStore } from "../src/auth/review-pending";
import { presentAuthenticatedReview } from "../src/auth/review-presentation";
import { provisionOauthDb } from "../src/db/provision";
import { openMemoryDb } from "./helpers";
import { preparedReviewFixture } from "./review-fixture";

vi.mock("../src/vault/review-baseline", () => ({ managedReviewBaselineMatches: () => true }));

type Mode = Parameters<typeof presentAuthenticatedReview>[5];
type Req = () => Response | Promise<Response>;

function seedReview(db: ReturnType<typeof openMemoryDb>, now: number) {
  provisionOauthDb(db);
  const user = claimOperator(db, { username: "operator", passwordHash: "fixture", now });
  if (!user.ok) throw new Error("fixture operator unavailable");
  const sessionId = createSession(db, user.sub, now);
  const origin = "https://example.invalid";
  const auth = ServerConfigSchema.shape.auth.parse({
    mode: "jwt",
    resource: `${origin}/mcp`,
    as: { enabled: true, issuer: origin },
  });
  const browser = createAsBrowser({ auth, db, secret: "fixture-secret", now: () => now });
  const store = new PendingReviewStore(db);
  const prepared = preparedReviewFixture(
    {
      vaultId: "main",
      root: "/data/vault",
      rel: "agenda.md",
      before: "Before meeting",
      after: "After meeting",
    },
    user.sub,
  );
  const caller = { ...prepared.caller, callerSub: user.sub, grantId: "internal-fixture-grant" };
  const reviewId = store.add({ ...prepared, caller, currentCaller: () => caller }, now);
  if (!reviewId) throw new Error("fixture review unavailable");
  return { sessionId, sub: user.sub, origin, browser, store, prepared, caller, reviewId };
}

type Seed = ReturnType<typeof seedReview>;

function presentationApp(seed: Seed, mode: Mode) {
  const app = new Hono();
  app.post("/fixture", (c) =>
    presentAuthenticatedReview(
      c,
      seed.browser,
      seed.store,
      seed.reviewId,
      c.req.header("x-fixture-csrf") ?? "",
      mode,
    ),
  );
  app.get("/fixture-form", (c) =>
    c.text(seed.browser.formToken(c, `review-present:${seed.reviewId}`, seed.browser.sessionOf(c))),
  );
  return app;
}

async function expectReviewPage(request: Req, seed: Seed, mode: Mode): Promise<string> {
  const page = await request();
  expect(page.status).toBe(200);
  expect(page.headers.get("cache-control")).toBe("no-store");
  expect(page.headers.get("referrer-policy")).toBe("no-referrer");
  const html = await page.text();
  expect(html).toContain("Before meeting");
  expect(html).toContain("After meeting");
  expect(html).toContain("operator");
  for (const privateValue of [
    seed.sessionId,
    seed.sub,
    seed.caller.grantId,
    seed.prepared.effect.root,
  ])
    expect(html).not.toContain(privateValue);
  if (mode === "decision") {
    expect(html).toContain("Approve with passkey");
    expect(html).toContain(`data-review="${seed.reviewId}"`);
    expect(html).not.toContain(`/${seed.reviewId}`);
    expect(page.headers.get("content-security-policy")).toContain("script-src 'self'");
  } else {
    expect(html).not.toContain(seed.reviewId);
    expect(html).not.toContain("Approve with passkey");
  }
  expect(await (await request()).text()).toBe(html);
  return html;
}

it.each(["read-only", "decision"] as const)(
  "presents an authenticated session's %s comparison",
  async (mode) => {
    const db = openMemoryDb();
    const now = 1_800_000_000_000;
    try {
      const seed = seedReview(db, now);
      const app = presentationApp(seed, mode);
      const headers = { cookie: `__Host-otc_as=${seed.sessionId}` };
      const csrf = await (await app.request(`${seed.origin}/fixture-form`, { headers })).text();
      const request = () =>
        app.request(`${seed.origin}/fixture`, {
          method: "POST",
          headers: { ...headers, origin: seed.origin, "x-fixture-csrf": csrf },
        });
      await expectReviewPage(request, seed, mode);
      deleteSession(db, seed.sessionId);
      const ended = await request();
      expect(ended.status).toBe(404);
      expect(await ended.text()).not.toContain("Before meeting");
    } finally {
      db.close();
    }
  },
);
