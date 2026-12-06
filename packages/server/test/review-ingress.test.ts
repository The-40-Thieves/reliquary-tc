import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { Hono } from "hono";
import { expect, it } from "vitest";
import { createAsBrowser } from "../src/auth/as-session";
import { PendingReviewStore } from "../src/auth/review-pending";
import { provisionOauthDb } from "../src/db/provision";
import { createReviewIngress } from "../src/transports/review-ingress";
import { mountPrivateReviewRoutes } from "../src/transports/review-routes";
import { openMemoryDb } from "./helpers";

const ORIGIN = "https://review.example";
const NOW = 1_800_000_000_000;

it("bounds all review navigation before authentication and closes the route bundle", async () => {
  const db = openMemoryDb();
  provisionOauthDb(db);
  let now = NOW;
  const auth = ServerConfigSchema.shape.auth.parse({
    mode: "jwt",
    resource: `${ORIGIN}/mcp`,
    as: { enabled: true, issuer: ORIGIN },
  });
  const browser = createAsBrowser({ auth, db, secret: "fixture-secret", now: () => now });
  const store = new PendingReviewStore(db);
  const app = new Hono();
  try {
    const mounted = mountPrivateReviewRoutes(app, browser, store);
    expect(mounted).toBeDefined();
    expect(mountPrivateReviewRoutes(new Hono(), browser, store)).toBeUndefined();
    for (let i = 0; i < 48; i++)
      expect((await app.request(`${ORIGIN}/oauth/review`)).status).toBe(404);
    const limited = await app.request(`${ORIGIN}/oauth/review.css`);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(limited.headers.get("cache-control")).toBe("no-store");
    now += 60_000;
    expect((await app.request(`${ORIGIN}/oauth/review.css`)).status).toBe(200);
    mounted?.close();
    mounted?.close();
    expect((await app.request(`${ORIGIN}/oauth/review.css`)).status).toBe(404);
    expect(mountPrivateReviewRoutes(new Hono(), browser, store)).toBeUndefined();
  } finally {
    store.close(now);
    db.close();
  }
});

it("shares the service budget across independent attributed sources", async () => {
  let now = NOW;
  const app = new Hono();
  const ingress = createReviewIngress(() => now);
  app.use("*", ingress.middleware);
  app.get("/", (c) => c.text("Available"));
  const request = (i: number) =>
    app.request(ORIGIN, {}, { incoming: { socket: { remoteAddress: `192.0.2.${i + 1}` } } });
  try {
    for (let i = 0; i < 160; i++) expect((await request(i)).status).toBe(200);
    now += 59_999;
    expect((await request(160)).status).toBe(429);
    now++;
    expect((await request(160)).status).toBe(200);
    now--;
    expect((await request(161)).status).toBe(404);
  } finally {
    ingress.close();
  }
});

it("retains occupied ingress slots until the requests settle", async () => {
  let now = NOW;
  const app = new Hono();
  const ingress = createReviewIngress(() => now);
  const releases: (() => void)[] = [];
  app.use("*", ingress.middleware);
  app.get("/", async (c) => {
    await new Promise<void>((resolve) => releases.push(resolve));
    return c.text("Available");
  });
  const pending = Array.from({ length: 16 }, () => app.request(ORIGIN));
  try {
    expect(releases).toHaveLength(16);
    now += 60_000;
    expect((await app.request(ORIGIN)).status).toBe(429);
    releases[0]?.();
    expect((await pending[0])?.status).toBe(200);
    pending.push(app.request(ORIGIN));
    expect(releases).toHaveLength(17);
    expect((await app.request(ORIGIN)).status).toBe(429);
  } finally {
    ingress.close();
    for (const release of releases) release();
    await Promise.all(pending);
  }
});
