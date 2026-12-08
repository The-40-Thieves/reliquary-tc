import { randomBytes } from "node:crypto";
// Managed review on the operator's Prometheus exposition: what is counted, that the labels carry
// nothing about a vault, note or person, that no MCP caller can read it, and that counting never
// changes or fails the review it observes.
import { SignJWT } from "jose";
import { afterEach, expect, it, vi } from "vitest";
import { buildJwtVerifier } from "../src/auth/jwt-boot";
import { createMetricsApp } from "../src/metrics/endpoint";
import { MetricsRecorder } from "../src/metrics/registry";
import { RateLimiter } from "../src/throttle";
import { buildAdminTools } from "../src/tools/m6/admin-tools";
import type { M6Deps } from "../src/tools/m6/shared";
import { BOTH, LINK_KEY, modernCaller } from "./managed-review-link-fixture";
import {
  AFTER,
  addNote,
  approve,
  callerCtx,
  events,
  type Harness,
  NOTE,
  noteText,
  ON,
  refused,
  send,
  tempDir,
  wired,
} from "./managed-review-live-fixture";
import { decline } from "./managed-review-status-fixture";

const FAMILY = "reliquary_tc_managed_review_";
const OFF = { ...ON, marker: undefined };
const SECRET = randomBytes(32).toString("hex");
const SAMPLE = /^reliquary_tc_managed_review_[a-z_]+\{(event|cause|outcome|state)="[a-z_]+"\} \d+$/;

afterEach(() => vi.useRealTimers());

/** Every review sample on the exposition, without the HELP and TYPE lines. Read one family at a
 * time: after the transports close, the scrape of an unrelated gauge finds its database closed. */
async function samples(metrics: MetricsRecorder): Promise<string[]> {
  const { registry } = metrics;
  const names = registry.getMetricsAsArray().map((metric) => metric.name);
  const families = names.filter((name) => name.startsWith(FAMILY));
  const texts = await Promise.all(families.map((name) => registry.getSingleMetricAsString(name)));
  return texts.flatMap((text) => text.split("\n")).filter((line) => line.startsWith(FAMILY));
}

async function sampleOf(h: Pick<Harness, "metrics">, series: string): Promise<number | undefined> {
  const line = (await samples(h.metrics)).find((s) => s.startsWith(`${FAMILY}${series} `));
  return line === undefined ? undefined : Number(line.slice(line.lastIndexOf(" ") + 1));
}

it("counts an approved review from admission to the write, by audit event", async () => {
  const h = await wired(ON);
  refused(await send(h));
  refused(await send(h));
  expect(await sampleOf(h, 'open{state="undecided"}')).toBe(1);
  await approve(h);
  expect(await sampleOf(h, 'open{state="approved"}')).toBe(1);
  expect((await send(h)).ok).toBe(true);
  for (const event of ["requested", "approved", "execution_started", "execution_completed"])
    expect(await sampleOf(h, `events_total{event="${event}"}`), event).toBe(1);
  expect(await sampleOf(h, 'admissions_total{outcome="created"}')).toBe(1);
  expect(await sampleOf(h, 'admissions_total{outcome="coalesced"}')).toBe(1);
  for (const state of ["undecided", "approved", "executing"])
    expect(await sampleOf(h, `open{state="${state}"}`), state).toBe(0);
  expect(await sampleOf(h, 'service_state{state="open"}')).toBe(1);
  expect(await sampleOf(h, 'service_state{state="closed"}')).toBe(0);
});

it("counts a decline, the refused resend after it, and an expiry", async () => {
  const h = await wired(ON);
  refused(await send(h));
  await decline(h);
  refused(await send(h));
  expect(await sampleOf(h, 'events_total{event="declined"}')).toBe(1);
  expect(await sampleOf(h, 'admissions_total{outcome="not_admitted"}')).toBe(1);
  addNote(h, "other.md");
  refused(await send(h, "v1", "other.md"));
  h.wiring.managedReviews?.expire(Date.now() + 16 * 60_000);
  expect(await sampleOf(h, 'events_total{event="expired"}')).toBe(1);
  expect(await sampleOf(h, 'open{state="undecided"}')).toBe(0);
});

it("counts what a closing service invalidates, and reports the service closed", async () => {
  const h = await wired(ON);
  refused(await send(h));
  await h.wiring.close();
  expect(await sampleOf(h, 'events_total{event="invalidated"}')).toBe(1);
  expect(await sampleOf(h, 'invalidations_total{cause="service_close"}')).toBe(1);
  expect(await sampleOf(h, 'open{state="undecided"}')).toBe(0);
  expect(await sampleOf(h, 'service_state{state="open"}')).toBe(0);
  expect(await sampleOf(h, 'service_state{state="closed"}')).toBe(1);
});

it("reports the service closed when the review store closes by itself", async () => {
  const h = await wired(ON);
  h.wiring.managedReviews?.close(Date.now());
  expect(await sampleOf(h, 'service_state{state="open"}')).toBe(0);
  expect(await sampleOf(h, 'service_state{state="closed"}')).toBe(1);
});

it("names the cleanup sweep as the cause when it ends an approved review", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const h = await wired(ON);
  refused(await send(h));
  await approve(h);
  h.history.prepare("UPDATE reviewer_designations SET revoked_at = ?").run(Date.now());
  vi.advanceTimersByTime(15_000);
  expect(await sampleOf(h, 'invalidations_total{cause="sweep"}')).toBe(1);
  expect(await sampleOf(h, 'open{state="approved"}')).toBe(0);
});

it("counts a call refused by the preparation budget", async () => {
  const h = await wired(ON);
  for (let i = 0; i < 11; i++) refused(await send(h));
  expect(await sampleOf(h, 'admissions_total{outcome="budget"}')).toBe(1);
  expect(await sampleOf(h, 'events_total{event="requested"}')).toBe(1);
});

it("counts a review link prompt once sent, and once withheld from a client that answered", async () => {
  const h = await wired(ON);
  const onReviewLinkPrompt = (outcome: "sent" | "withheld") =>
    h.metrics.managedReview.linkPrompt(outcome);
  const call = modernCaller(h, BOTH, {}, undefined, { onReviewLinkPrompt });
  expect((await call()).asks).toEqual([LINK_KEY]);
  expect((await call({ inputResponses: { [LINK_KEY]: { action: "accept" } } })).refused).toBe(true);
  expect(await sampleOf(h, 'link_prompts_total{outcome="sent"}')).toBe(1);
  expect(await sampleOf(h, 'link_prompts_total{outcome="withheld"}')).toBe(1);
});

it("labels a series with a closed category only: no vault, path, account, client or id", async () => {
  const h = await wired(ON);
  refused(await send(h));
  await decline(h);
  refused(await send(h));
  await h.wiring.close();
  const lines = await samples(h.metrics);
  expect(lines.length).toBeGreaterThan(5);
  for (const line of lines) expect(line).toMatch(SAMPLE);
  const text = lines.join("\n");
  for (const secret of [h.sub, NOTE, "v1", "writer", h.sessionId])
    expect(text).not.toContain(secret);
});

it.each([
  ["the deployment marker", OFF],
  ["the deployment key", { ...ON, rootKey: false }],
  ["the vault's key", { ...ON, vaultKey: false }],
])("exposes no review series without %s", async (_name, sw) => {
  const h = await wired(sw);
  refused(await send(h));
  refused(await send(h));
  await h.wiring.close();
  expect(await samples(h.metrics)).toEqual([]);
});

function adminDeps(h: Harness): M6Deps {
  const deps = {
    vaultRegistry: h.vaultRegistry,
    rateLimiter: new RateLimiter(),
    version: "test",
    startedAt: 0,
    registeredTools: () => h.registry.list().length,
  };
  return deps as unknown as M6Deps;
}

it("shows no review series through get_metrics, to a vault-bound caller or an unbound one", async () => {
  const h = await wired(ON);
  refused(await send(h));
  await approve(h);
  expect((await send(h)).ok).toBe(true);
  expect((await samples(h.metrics)).length).toBeGreaterThan(0);
  h.vaultRegistry.register({ id: "v2", path: tempDir("review-metrics-v2-") });
  for (const tool of buildAdminTools(adminDeps(h))) h.registry.register(tool);
  const scopes = new Set(["admin:metrics"]);
  const outsider = { ...callerCtx(h, "v2"), grantedScopes: scopes };
  const operator = { ...outsider, vaultBound: false };
  for (const ctx of [outsider, operator]) {
    const result = await h.registry.dispatch("get_metrics", {}, ctx);
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result).toLowerCase()).not.toContain("review");
  }
});

it("refuses the exposition to a vault-bound token, and serves it to the unbound operator", async () => {
  const h = await wired(ON);
  refused(await send(h));
  const auth = {
    mode: "jwt",
    jwtSecret: SECRET,
    tokenTtlSeconds: 86400,
    rotationGraceSeconds: 0,
    requireJti: false,
  } as const;
  const verifier = buildJwtVerifier(auth) ?? undefined;
  const app = createMetricsApp({ recorder: h.metrics, bind: "0.0.0.0", port: 0, auth, verifier });
  const now = Math.floor(Date.now() / 1000);
  const get = async (claims: Record<string, unknown>) => {
    const token = await new SignJWT({ sub: "s", iat: now, exp: now + 600, ...claims })
      .setProtectedHeader({ alg: "HS256" })
      .sign(new TextEncoder().encode(SECRET));
    return app.request("/metrics", { headers: { authorization: `Bearer ${token}` } });
  };
  const bound = await get({ scopes: ["admin:metrics"], vault: "v2" });
  expect(bound.status).toBe(403);
  expect(await bound.text()).not.toContain("managed_review");
  const operator = await get({ scopes: ["admin:metrics"] });
  expect(operator.status).toBe(200);
  expect(await operator.text()).toContain(`${FAMILY}events_total{event="requested"} 1`);
});

it("completes a review unchanged when every metrics call throws", async () => {
  const metrics = new MetricsRecorder();
  const down = () => {
    throw new Error("metrics unavailable");
  };
  const spies = (["auditEvent", "admission", "linkPrompt", "bindService"] as const).map((name) =>
    vi.spyOn(metrics.managedReview, name).mockImplementation(down),
  );
  const h = await wired(ON, metrics);
  const call = modernCaller(h, BOTH, {}, undefined, {
    onReviewLinkPrompt: (outcome) => metrics.managedReview.linkPrompt(outcome),
  });
  expect((await call()).asks).toEqual([LINK_KEY]);
  refused(await send(h));
  await approve(h);
  expect((await send(h)).ok).toBe(true);
  expect(noteText(h)).toBe(AFTER);
  expect(events(h)).toEqual(["requested", "approved", "execution_started", "execution_completed"]);
  await h.wiring.close();
  for (const spy of spies) expect(spy).toHaveBeenCalled();
  expect(await samples(metrics)).toEqual([]);
});
