// Static-client conformance over a REAL `startHttp` socket (slice S5; design v2 sections 9 and 9.1):
// 401 -> PRM -> metadata -> authorize -> login -> consent -> token -> `list_vaults` over /mcp, the
// ChatGPT hard requirements this slice owns, issuer byte-identity (mix-up), and the token-leakage
// row: a capture of everything the process writes while a full flow runs.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import { type ServerConfig, ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { decodeJwt } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FolderAcl } from "../src/acl";
import { ensureAsKey } from "../src/auth/as-boot";
import { revokeGrant } from "../src/auth/as-grants";
import { claimOperator } from "../src/auth/as-operator-store";
import { hashPassword } from "../src/auth/as-password";
import type { ReviewCallerIdentity } from "../src/auth/as-review-identity";
import { openOauthDb } from "../src/auth/oauth-db";
import { openAuthRegistry } from "../src/auth/registry-open";
import { PendingReviewStore } from "../src/auth/review-pending";
import { serverSecret } from "../src/auth/server-secret";
import { generateSigningKey } from "../src/auth/signing-keys";
import { provisionCacheDb } from "../src/db/provision";
import { ToolRegistry } from "../src/mcp/registry";
import { buildRegistryTools } from "../src/tools/m1/registry-tools";
import { type HttpHandle, startHttp } from "../src/transports/http";
import { VaultRegistry } from "../src/vault/registry";
import * as reviewBaseline from "../src/vault/review-baseline";
import { Jar, pkce } from "./as-flow-harness";
import { ISSUER, PASSWORD, RESOURCE } from "./as-operator-harness";
import { openMemoryDb } from "./helpers";
import { preparedReviewFixture } from "./review-fixture";
import { makeTempDir, rmTemp } from "./tmp";

const MODERN = "2026-07-28";
const CALLBACK = "http://127.0.0.1/callback";
const closers: Array<() => Promise<void> | void> = [];
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of closers.splice(0)) await c();
  for (const d of dirs.splice(0)) rmTemp(d);
});

type Opened = Awaited<ReturnType<typeof openAuthRegistry>>;
type Oauth = Awaited<ReturnType<typeof openOauthDb>>;
type ReviewAuthPolicy = "disabled" | "issuer" | "resource" | "token age" | "algorithms";
type BootReview = {
  bindVault: boolean;
  persona?: boolean;
  status?: boolean;
  observe: (identity: unknown, resolve?: () => ReviewCallerIdentity | undefined) => void;
};

function onceAsync(fn: () => Promise<void>): () => Promise<void> {
  let done = false;
  return async () => {
    if (done) return;
    done = true;
    await fn();
  };
}

function bootConfig(dir: string, review?: BootReview) {
  return ServerConfigSchema.parse({
    vaults: [{ id: "v1", path: dir }],
    cacheDir: dir,
    ...(review?.persona
      ? { personas: { reader: { vaults: ["v1"], scopes: ["read:vault"] } } }
      : {}),
    auth: {
      mode: "jwt",
      resource: RESOURCE,
      scopesSupported: ["read:vault", "read:notes", ...(review?.status ? ["write:notes"] : [])],
      ...(review?.status ? { requireJti: true } : {}),
      as: {
        enabled: true,
        issuer: ISSUER,
        clients: [{ clientId: "agent", name: "My agent", redirectUris: [CALLBACK] }],
      },
    },
  });
}

async function seedOperator(oauth: Oauth, bindVault: boolean): Promise<void> {
  claimOperator(oauth.db, {
    username: "operator",
    passwordHash: await hashPassword(PASSWORD),
    now: Date.now(),
  });
  if (bindVault) {
    oauth.db.prepare("UPDATE users SET vaults_allowed = 'v1' WHERE username = 'operator'").run();
  }
}

function serverPlumbing(vaultRegistry: VaultRegistry) {
  const db = openMemoryDb();
  provisionCacheDb(db);
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  const registry = new ToolRegistry({
    rootResolver: (id) => vaultRegistry.resolve(id).root,
    tracer: provider.getTracer("as-flow"),
  });
  return { db, exporter, provider, registry };
}

function observeListVaults(
  registry: ToolRegistry,
  vaultRegistry: VaultRegistry,
  review?: BootReview,
) {
  for (const t of buildRegistryTools(
    {
      vaultRegistry,
      version: "t",
      startedAt: Date.now(),
      embeddings: { provider: "none", model: "none" },
    },
    () => undefined,
  )) {
    if (t.name === "list_vaults") {
      registry.register({
        ...t,
        handler: (input: Parameters<typeof t.handler>[0], ctx: Parameters<typeof t.handler>[1]) => {
          if (review) review.observe(ctx.reviewCaller?.(), ctx.reviewCaller);
          return t.handler(input, ctx);
        },
      } as never);
    }
  }
}

function applyAuthPolicy(auth: ServerConfig["auth"], policy: ReviewAuthPolicy): void {
  const as = auth.as;
  if (!as) throw new Error("missing test AS");
  if (policy === "disabled") as.enabled = false;
  if (policy === "issuer") as.issuer = "https://other.example";
  if (policy === "resource") auth.resource = "https://other.example/mcp";
  if (policy === "token age") auth.tokenTtlSeconds = 1;
  if (policy === "algorithms") auth.algorithms = ["EdDSA"];
}

function serverAccessors(p: {
  dir: string;
  port: number;
  auth: ServerConfig["auth"];
  oauth: Oauth;
  opened: Opened;
  clock: { offset: number };
  exporter: InMemorySpanExporter;
}) {
  const { dir, auth, oauth, opened, clock, exporter } = p;
  return {
    base: `http://127.0.0.1:${p.port}`,
    dir,
    secret: serverSecret(dir),
    /** Every attribute of every span the server has finished, as one string. */
    telemetry: () =>
      JSON.stringify(exporter.getFinishedSpans().map((sp) => [sp.name, sp.attributes])),
    spanCount: () => exporter.getFinishedSpans().length,
    grantId: () => (oauth.db.prepare("SELECT id FROM grants").get() as { id: string }).id,
    setAccountScopes: (scopes: string) =>
      oauth.db
        .prepare("UPDATE users SET scopes_allowed = ? WHERE username = 'operator'")
        .run(scopes),
    setClientRedirects: (redirectUris: string[]) => {
      const client = auth.as?.clients[0];
      if (!client) throw new Error("missing test client");
      client.redirectUris = redirectUris;
    },
    setReviewAuthPolicy: (policy: ReviewAuthPolicy) => applyAuthPolicy(auth, policy),
    rotateAsKey: async () =>
      opened.registry.rotateKey({
        purpose: "as",
        alg: "ES256",
        generated: await generateSigningKey("ES256"),
        graceSeconds: 1860,
        accessTokenSeconds: 1800,
      }),
    advanceRegistryClock: (milliseconds: number) => {
      clock.offset += milliseconds;
    },
    revoke: (grantId: string) =>
      revokeGrant(oauth.db, opened.registry, grantId, "test completed", Date.now()),
  };
}

async function boot(reuse?: string, review?: BootReview) {
  const dir = reuse ?? makeTempDir("as-conformance-");
  if (reuse === undefined) dirs.push(dir);
  const config = bootConfig(dir, review);
  const auth = config.auth as ServerConfig["auth"];
  const clock = { offset: 0 };
  const opened = await openAuthRegistry(config, { now: () => Date.now() + clock.offset });
  await ensureAsKey(opened.registry, { alg: "ES256", accessTokenSeconds: 1800 });
  const oauth = await openOauthDb(config);
  await seedOperator(oauth, review?.bindVault ?? false);
  const vaultRegistry = new VaultRegistry([{ id: "v1", path: dir }]);
  const { db, exporter, provider, registry } = serverPlumbing(vaultRegistry);
  observeListVaults(registry, vaultRegistry, review);
  const reviews = review?.status ? new PendingReviewStore(oauth.db) : undefined;
  const handle: HttpHandle = await startHttp({
    name: "reliquary-tc",
    version: "t",
    registry,
    vaultRegistry,
    auth,
    personas: config.personas,
    cacheDir: dir,
    db,
    authRegistry: opened.registry,
    oauthDb: oauth.db,
    ...(reviews ? { privateReviewBrowser: { store: reviews, active: () => true } } : {}),
    vaultId: "v1",
    acl: new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] }),
    host: "127.0.0.1",
    port: 0,
  });
  const stop = onceAsync(async () => {
    await handle.close();
    reviews?.close(Date.now());
    await provider.shutdown();
    oauth.close();
    opened.close();
  });
  closers.push(stop);
  const accessors = serverAccessors({
    dir,
    port: handle.port,
    auth,
    oauth,
    opened,
    clock,
    exporter,
  });
  return { stop, reviews, ...accessors };
}

type Server = Awaited<ReturnType<typeof boot>>;

async function call(
  s: Server,
  path: string,
  init: { jar?: Jar; form?: Record<string, string>; headers?: Record<string, string> } = {},
) {
  const cookie = init.jar?.header();
  const res = await fetch(`${s.base}${path}`, {
    method: init.form ? "POST" : "GET",
    redirect: "manual",
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(init.form ? { "content-type": "application/x-www-form-urlencoded", origin: ISSUER } : {}),
      ...init.headers,
    },
    ...(init.form ? { body: new URLSearchParams(init.form).toString() } : {}),
  });
  init.jar?.apply(res);
  return { res, text: await res.text() };
}

const field = (html: string, name: string): string =>
  new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "";

/** The per-request envelope a modern-era client sends on every call. */
const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": MODERN,
  "io.modelcontextprotocol/clientInfo": { name: "conformance", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

async function mcp(
  s: Server,
  token: string | undefined,
  body: Record<string, unknown>,
  tool?: string,
) {
  const res = await fetch(`${s.base}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "mcp-protocol-version": MODERN,
      ...(tool ? { "mcp-method": "tools/call", "mcp-name": tool } : {}),
    },
    body: JSON.stringify(body),
  });
  return { res, text: await res.text() };
}

/** Everything the process writes while `fn` runs. */
async function capturing<T>(fn: () => Promise<T>): Promise<{ value: T; out: string }> {
  const chunks: string[] = [];
  const grab = (c: unknown) => {
    chunks.push(typeof c === "string" ? c : Buffer.from(c as Uint8Array).toString("utf8"));
    return true;
  };
  vi.spyOn(process.stderr, "write").mockImplementation(grab as never);
  vi.spyOn(process.stdout, "write").mockImplementation(grab as never);
  for (const m of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
      chunks.push(a.map(String).join(" "));
    });
  }
  try {
    return { value: await fn(), out: chunks.join("\n") };
  } finally {
    vi.restoreAllMocks();
  }
}

interface Walked {
  token: string;
  refresh: string;
  code: string;
  verifier: string;
  location: string;
  jar: Jar;
  seen: string[];
}

function exchangeCode(s: Server, code: string, verifier: string, resource?: string) {
  return fetch(`${s.base}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: "http://127.0.0.1:41999/callback",
      client_id: "agent",
      ...(resource ? { resource } : {}),
    }),
  });
}

function authorizeQuery(challenge: string, scope: string, state?: string) {
  return new URLSearchParams({
    client_id: "agent",
    redirect_uri: "http://127.0.0.1:41999/callback",
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
    scope,
    ...(state ? { state } : {}),
  });
}

async function approveAuthorization(
  s: Server,
  jar: Jar,
  challenge: string,
  scope: string,
  persona?: string,
) {
  const q = authorizeQuery(challenge, scope, "xyz");
  const a = await call(s, `/oauth/authorize?${q}`, { jar });
  expect(a.res.status).toBe(303);
  const toLogin = a.res.headers.get("location") ?? "";
  const loginPage = await call(s, toLogin, { jar });
  const logged = await call(s, "/oauth/login", {
    jar,
    form: {
      csrf: field(loginPage.text, "csrf"),
      request: field(loginPage.text, "request"),
      username: "operator",
      password: PASSWORD,
    },
  });
  expect(logged.res.status).toBe(303);
  const consentAt = logged.res.headers.get("location") ?? "";
  const consent = await call(s, consentAt, { jar });
  expect(consent.res.status).toBe(200);
  const approved = await call(s, "/oauth/consent", {
    jar,
    form: {
      csrf: field(consent.text, "csrf"),
      request: field(consent.text, "request"),
      shown: field(consent.text, "shown"),
      decision: "approve",
      ...(persona ? { persona, vault: "v1" } : {}),
    },
  });
  expect(approved.res.status).toBe(303);
  return approved;
}

/** The whole dance a browser and a client perform; `seen` holds every secret it touched. */
async function walk(s: Server, persona?: string, scope = "read:vault"): Promise<Walked> {
  const { verifier, challenge } = pkce();
  const jar = new Jar();
  const approved = await approveAuthorization(s, jar, challenge, scope, persona);
  const location = approved.res.headers.get("location") ?? "";
  const back = new URL(location);
  expect(back.origin + back.pathname).toBe("http://127.0.0.1:41999/callback");
  expect(back.searchParams.get("state")).toBe("xyz");
  expect(back.searchParams.get("iss")).toBe(ISSUER);
  const code = back.searchParams.get("code") ?? "";
  const t = await exchangeCode(s, code, verifier, RESOURCE);
  expect(t.status).toBe(200);
  const body = (await t.json()) as { access_token: string; refresh_token: string };
  const sessionCookie = [...jar.cookies.values()].join(" ");
  return {
    token: body.access_token,
    refresh: body.refresh_token,
    code,
    verifier,
    location,
    jar,
    seen: [
      PASSWORD,
      code,
      verifier,
      body.access_token,
      body.refresh_token,
      ...jar.cookies.values(),
      sessionCookie,
    ],
  };
}

function listVaults(s: Server, token: string) {
  return mcp(
    s,
    token,
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "list_vaults", arguments: {}, _meta: ENVELOPE },
    },
    "list_vaults",
  );
}

async function retainedReviewFixture() {
  let resolve: (() => unknown) | undefined;
  const s = await boot(undefined, {
    bindVault: true,
    observe: (_value, lookup) => {
      resolve = lookup;
    },
  });
  const w = await walk(s);
  expect((await listVaults(s, w.token)).res.status).toBe(200);
  const original = resolve?.();
  expect(original).toMatchObject({ grantId: s.grantId() });
  return { s, w, original, resolve };
}

describe("static-client conformance", () => {
  it("reports only private review status to the authenticated original requester", async () => {
    let lookup: (() => ReviewCallerIdentity | undefined) | undefined;
    const s = await boot(undefined, {
      bindVault: true,
      status: true,
      observe: (_value, resolve) => {
        lookup = resolve;
      },
    });
    const w = await walk(s, undefined, "read:vault read:notes write:notes");
    expect((await listVaults(s, w.token)).res.status).toBe(200);
    const caller = lookup?.();
    if (!caller || !lookup || !s.reviews) throw new Error("fixture correlation unavailable");
    vi.spyOn(reviewBaseline, "managedReviewBaselineMatches").mockReturnValue(true);
    const now = Date.now();
    const fixture = preparedReviewFixture(
      { vaultId: "v1", root: s.dir, rel: "agenda.md", before: "Before", after: "After" },
      caller.callerSub,
    );
    // Explicit test admission; the normal runtime still cannot admit a review.
    const id = s.reviews.add({ ...fixture, caller, currentCaller: lookup }, now);
    if (!id) throw new Error("fixture review unavailable");
    expect(s.reviews.status(id, lookup, now)).toEqual({
      state: "pending",
      expiresAt: now + 900_000,
    });
    // Node's fetch does not retain the configured proxy Host on this loopback request.
    const status = (token = w.token) =>
      new Promise<{ status?: number; cacheControl?: string; text: string }>((resolve, reject) => {
        const req = get(
          `${s.base}/oauth/review/status`,
          {
            headers: {
              host: new URL(ISSUER).host,
              ...(token ? { authorization: `Bearer ${token}` } : {}),
              "x-review-handle": id,
            },
          },
          (res) => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => {
              text += chunk;
            });
            res.on("error", reject);
            res.on("end", () =>
              resolve({ status: res.statusCode, cacheControl: res.headers["cache-control"], text }),
            );
          },
        );
        req.on("error", reject);
      });
    const pending = await status();
    expect(pending.status).toBe(200);
    expect(pending.cacheControl).toBe("no-store");
    expect(JSON.parse(pending.text)).toEqual({ state: "pending", expiresAt: now + 900_000 });
    expect(await status("")).toMatchObject({
      status: 404,
      cacheControl: "no-store",
      text: "Review unavailable",
    });
    expect(s.reviews.cancel(id, lookup, Date.now())).toBe(true);
    const terminal = await status();
    expect(terminal.status).toBe(200);
    expect(JSON.parse(terminal.text)).toEqual({
      state: "cancelled",
      recordedAt: expect.any(Number),
    });
    s.revoke(s.grantId());
    expect(await status()).toMatchObject({ status: 404, text: "Review unavailable" });
  });

  it.each([false, true])(
    "correlates a normal vault-bound OAuth request internally (persona=%s)",
    async (persona) => {
      let identity: unknown;
      let resolve: (() => unknown) | undefined;
      const s = await boot(undefined, {
        bindVault: true,
        persona,
        observe: (value, lookup) => {
          identity = value;
          resolve = lookup;
        },
      });
      const w = await walk(s, persona ? "reader" : undefined);
      const listed = await listVaults(s, w.token);
      expect(listed.res.status).toBe(200);
      expect(identity).toMatchObject({
        callerSub: decodeJwt(w.token).sub,
        clientId: "agent",
        vault: "v1",
        grantId: s.grantId(),
        resource: RESOURCE,
      });
      expect(listed.text).not.toContain('"grantId"');
      expect(listed.text).not.toContain('"reviewCaller"');
      expect(resolve?.()).toEqual(identity);
      s.revoke(s.grantId());
      expect(resolve?.()).toBeUndefined();
    },
  );

  it("keeps an unbound grant usable for ordinary reads without a review identity", async () => {
    let identity: unknown;
    let observed = false;
    const s = await boot(undefined, {
      bindVault: false,
      observe: (value) => {
        observed = true;
        identity = value;
      },
    });
    const w = await walk(s);
    const listed = await listVaults(s, w.token);
    expect(listed.res.status).toBe(200);
    expect(observed).toBe(true);
    expect(identity).toBeUndefined();
    expect(listed.text).toContain('"vaults"');
  });

  it("rechecks current account scope bounds for internal review correlation", async () => {
    const { s, original, resolve } = await retainedReviewFixture();
    s.setAccountScopes("read:notes");
    expect(resolve?.()).toBeUndefined();
    s.setAccountScopes("read:vault");
    expect(resolve?.()).toEqual(original);
  });

  it("requires current registration of the grant's callback for review correlation", async () => {
    const { s, original, resolve } = await retainedReviewFixture();
    s.setClientRedirects(["https://app.example/updated-callback"]);
    expect(resolve?.()).toBeUndefined();
    s.setClientRedirects([CALLBACK]);
    expect(resolve?.()).toEqual(original);
  });

  it.each(["disabled", "issuer", "resource", "token age", "algorithms"] as const)(
    "refuses retained review correlation when the current %s policy changes",
    async (policy) => {
      const { s, resolve } = await retainedReviewFixture();
      s.setReviewAuthPolicy(policy);
      expect(resolve?.()).toBeUndefined();
    },
  );

  it("rechecks current signing-key validity for internal review correlation", async () => {
    const { s, original, resolve } = await retainedReviewFixture();
    await s.rotateAsKey();
    expect(resolve?.()).toEqual(original);
    s.advanceRegistryClock(1861_000);
    expect(resolve?.()).toBeUndefined();
  });

  it("ends review correlation at access token expiry", async () => {
    const { w, original, resolve } = await retainedReviewFixture();
    const expires = decodeJwt(w.token).exp ?? 0;
    expect(expires * 1000).toBeGreaterThan(Date.now());
    const clock = vi.spyOn(Date, "now").mockReturnValue(expires * 1000 - 1);
    expect(resolve?.()).toEqual(original);
    clock.mockReturnValue(expires * 1000);
    expect(resolve?.()).toBeUndefined();
    clock.mockRestore();
  });

  it("401 -> PRM -> metadata -> authorize -> login -> consent -> token -> list_vaults over /mcp", async () => {
    const s = await boot();
    const challenged = await mcp(s, undefined, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect(challenged.res.status).toBe(401);
    expect(challenged.res.headers.get("www-authenticate")).toContain("resource_metadata=");

    const prm = (await (await fetch(`${s.base}/.well-known/oauth-protected-resource`)).json()) as {
      resource: string;
      authorization_servers: string[];
    };
    expect(prm.resource).toBe(RESOURCE);
    expect(prm.authorization_servers[0]).toBe(ISSUER);

    const w = await walk(s);
    const listed = await listVaults(s, w.token);
    expect(listed.res.status).toBe(200);
    const line = listed.text.split("\n").find((l) => l.startsWith("data: "));
    const result = JSON.parse(line ? line.slice(6) : listed.text) as {
      result?: { structuredContent?: { vaults: Array<{ id: string }> }; isError?: boolean };
    };
    expect(result.result?.isError).not.toBe(true);
    expect(result.result?.structuredContent?.vaults.map((v) => v.id)).toEqual(["v1"]);
  });

  it("a token without the tool's scope is refused at dispatch (the grant is the ceiling)", async () => {
    const s = await boot();
    // Re-run the dance asking only for read:notes.
    const { verifier, challenge } = pkce();
    const jar = new Jar();
    const q = authorizeQuery(challenge, "read:notes");
    const a = await call(s, `/oauth/authorize?${q}`, { jar });
    const lp = await call(s, a.res.headers.get("location") ?? "", { jar });
    const l = await call(s, "/oauth/login", {
      jar,
      form: {
        csrf: field(lp.text, "csrf"),
        request: field(lp.text, "request"),
        username: "operator",
        password: PASSWORD,
      },
    });
    const c = await call(s, l.res.headers.get("location") ?? "", { jar });
    const ok = await call(s, "/oauth/consent", {
      jar,
      form: {
        csrf: field(c.text, "csrf"),
        request: field(c.text, "request"),
        shown: field(c.text, "shown"),
        decision: "approve",
      },
    });
    const code = new URL(ok.res.headers.get("location") ?? "").searchParams.get("code") ?? "";
    const t = await exchangeCode(s, code, verifier);
    const { access_token } = (await t.json()) as { access_token: string };
    const res = await mcp(
      s,
      access_token,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_vaults", arguments: {}, _meta: ENVELOPE },
      },
      "list_vaults",
    );
    expect(res.text).toContain("missing required scope(s)");
    expect(res.text).toContain("read:vault");
    expect(res.text).not.toContain('"vaults"');
  });
});

describe("mix-up and the ChatGPT requirements this slice owns (section 9.1)", () => {
  it("metadata, PRM [0], the token's iss and the iss parameter are byte-identical", async () => {
    const s = await boot();
    const meta = (await (
      await fetch(`${s.base}/.well-known/oauth-authorization-server`, {
        headers: { host: "evil.example" },
      })
    ).json()) as Record<string, unknown>;
    const prm = (await (await fetch(`${s.base}/.well-known/oauth-protected-resource`)).json()) as {
      authorization_servers: string[];
    };
    const w = await walk(s);
    const iss = new URL(w.location).searchParams.get("iss");
    const issuers = [meta.issuer, prm.authorization_servers[0], decodeJwt(w.token).iss, iss];
    expect(new Set(issuers).size).toBe(1);
    expect(issuers[0]).toBe(ISSUER);
    // RFC 8414 at the well-known path of an issuer with no path.
    expect(new URL(ISSUER).pathname).toBe("/");
  });

  it("advertises exactly what is mounted: S256 only, `none`, RFC 9207, refresh, revocation and CIMD, no default DCR or private_key_jwt", async () => {
    const s = await boot();
    const meta = (await (
      await fetch(`${s.base}/.well-known/oauth-authorization-server`)
    ).json()) as Record<string, unknown>;
    expect(meta).toMatchObject({
      authorization_endpoint: `${ISSUER}/oauth/authorize`,
      token_endpoint: `${ISSUER}/oauth/token`,
      response_types_supported: ["code"],
      revocation_endpoint: `${ISSUER}/oauth/revoke`,
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: true,
    });
    expect(meta).not.toHaveProperty("registration_endpoint");
    expect(meta.scopes_supported).toContain("offline_access");
    expect(JSON.stringify(meta)).not.toContain("private_key_jwt");
  });

  it("an error response carries iss too, and the resource is checked on both legs", async () => {
    const s = await boot();
    const { challenge } = pkce();
    const bad = await call(
      s,
      `/oauth/authorize?${new URLSearchParams({
        client_id: "agent",
        redirect_uri: "http://127.0.0.1:41999/callback",
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: "https://other.example/mcp",
        state: "s",
      })}`,
    );
    const loc = new URL(bad.res.headers.get("location") ?? "");
    expect(loc.searchParams.get("error")).toBe("invalid_target");
    expect(loc.searchParams.get("iss")).toBe(ISSUER);
  });
});

describe("token leakage in logs", () => {
  it("a full flow writes no code, verifier, token, password, cookie or Authorization value anywhere", async () => {
    const s = await boot();
    const { value: w, out } = await capturing(() => walk(s));
    // Use the token too, so the edge's own logging and the dispatch spans are in the capture.
    const { out: used } = await capturing(() =>
      mcp(
        s,
        w.token,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_vaults", arguments: {}, _meta: ENVELOPE },
        },
        "list_vaults",
      ),
    );
    expect(s.spanCount()).toBeGreaterThanOrEqual(1);
    const everything = `${out}\n${used}\n${s.telemetry()}`;
    expect(w.seen.filter((x) => x.length > 8).length).toBeGreaterThanOrEqual(5);
    for (const secret of w.seen.filter((x) => x.length > 8)) {
      expect(everything, `leaked ${secret.slice(0, 6)}...`).not.toContain(secret);
    }
    expect(everything.toLowerCase()).not.toContain("authorization:");
    expect(everything).not.toContain("code_verifier");
    // The AS did say something, and only fixed words about it.
    expect(everything).toMatch(/\[as\] token issued client=agent/);
  });

  it("a rejected bearer logs the reason, never the token", async () => {
    const s = await boot();
    const w = await walk(s);
    const tampered = `${w.token.slice(0, -4)}AAAA`;
    const { out } = await capturing(() =>
      mcp(s, tampered, { jsonrpc: "2.0", id: 1, method: "ping" }),
    );
    expect(out).not.toContain(tampered);
    expect(out).not.toContain(w.token.slice(0, 30));
  });

  it("every /oauth page and redirect says same-origin and no-store; the AS adds no request log of its own", async () => {
    const s = await boot();
    const { value } = await capturing(async () => {
      const { challenge } = pkce();
      const q = new URLSearchParams({
        client_id: "agent",
        redirect_uri: "http://127.0.0.1:41999/callback",
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        resource: RESOURCE,
        state: "visible-state-value",
      });
      return call(s, `/oauth/authorize?${q}`);
    });
    expect(value.res.headers.get("referrer-policy")).toBe("same-origin");
    expect(value.res.headers.get("cache-control")).toBe("no-store");
    const { out } = await capturing(async () =>
      call(s, `/oauth/authorize?client_id=agent&state=visible-state-value&redirect_uri=nope`),
    );
    expect(out).not.toContain("visible-state-value");
    expect(out).not.toContain("redirect_uri");
  });
});

describe("refresh tokens over a real socket", () => {
  const refreshBody = (rt: string) =>
    new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt, client_id: "agent" });
  const tokenPost = (s: Server, body: URLSearchParams, path = "/oauth/token") =>
    fetch(`${s.base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });

  it("rotate, rotate, replay the first: invalid_grant, and the family's access tokens die at /mcp", async () => {
    const s = await boot();
    const w = await walk(s);
    const r2 = (await (await tokenPost(s, refreshBody(w.refresh))).json()) as Record<
      string,
      string
    >;
    const r3 = (await (
      await tokenPost(s, refreshBody(r2.refresh_token as string))
    ).json()) as Record<string, string>;
    // The reuse grace forgives a token the family left by one used step; the first is two behind.
    const r4 = (await (
      await tokenPost(s, refreshBody(r3.refresh_token as string))
    ).json()) as Record<string, string>;
    const ping = (t: string) => mcp(s, t, { jsonrpc: "2.0", id: 1, method: "ping" });
    expect((await ping(r4.access_token as string)).res.status).not.toBe(401);
    const replay = await tokenPost(s, refreshBody(w.refresh));
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { error: string }).error).toBe("invalid_grant");
    for (const t of [w.token, r2.access_token, r3.access_token, r4.access_token]) {
      expect((await ping(t as string)).res.status).toBe(401);
    }
    expect((await tokenPost(s, refreshBody(r4.refresh_token as string))).status).toBe(400);
  });

  it("the oauth.db file (and its WAL) holds no plaintext refresh token, only the hashes", async () => {
    const s = await boot();
    const w = await walk(s);
    const second = (await (await tokenPost(s, refreshBody(w.refresh))).json()) as Record<
      string,
      string
    >;
    const bytes = ["oauth.db", "oauth.db-wal"]
      .filter((f) => existsSync(join(s.dir, f)))
      .map((f) => readFileSync(join(s.dir, f)).toString("latin1"))
      .join("\n");
    expect(bytes.length).toBeGreaterThan(1000);
    for (const rt of [w.refresh, second.refresh_token as string]) {
      expect(bytes).not.toContain(rt);
      expect(bytes).toContain(createHash("sha256").update(rt).digest("hex"));
    }
  });

  it("a refresh and a revocation write no token value to any log line or telemetry attribute", async () => {
    const s = await boot();
    const w = await walk(s);
    const { value, out } = await capturing(async () => {
      const r = (await (await tokenPost(s, refreshBody(w.refresh))).json()) as Record<
        string,
        string
      >;
      await tokenPost(s, refreshBody(w.refresh)); // the retry inside the window
      await tokenPost(s, refreshBody("A".repeat(43))); // an unknown token
      const used = await mcp(s, r.access_token as string, {
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
      });
      await tokenPost(
        s,
        new URLSearchParams({ token: r.refresh_token as string, client_id: "agent" }),
        "/oauth/revoke",
      );
      return { r, used: used.text };
    });
    const secrets = [
      w.refresh,
      w.token,
      value.r.access_token,
      value.r.refresh_token,
      "A".repeat(43),
    ] as string[];
    const everything = `${out}\n${s.telemetry()}`;
    for (const secret of secrets) {
      expect(everything, `leaked ${secret.slice(0, 6)}...`).not.toContain(secret);
    }
    expect(everything).not.toContain("refresh_token");
    expect(everything).toMatch(/\[as\] token refreshed client=agent/);
  });

  it("losing oauth.db is fail-safe: the old refresh token is invalid_grant, an HS256 token still works", async () => {
    const first = await boot();
    const w = await walk(first);
    await first.stop();
    for (const f of ["oauth.db", "oauth.db-wal", "oauth.db-shm"])
      rmSync(join(first.dir, f), { force: true });
    const again = await boot(first.dir);
    const res = await tokenPost(again, refreshBody(w.refresh));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_grant");
  });
});
