import { get } from "node:http";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { expect, it, type MockInstance, vi } from "vitest";
import { FolderAcl } from "../src/acl";
import { claimOperator, createSession } from "../src/auth/as-operator-store";
import { openOauthDb } from "../src/auth/oauth-db";
import { provisionCacheDb } from "../src/db/provision";
import { MetricsRecorder } from "../src/metrics/registry";
import { wireTransports } from "../src/runtime/transport-wiring";
import { JobQueue } from "../src/scheduler/job-queue";
import * as serving from "../src/transports/serve";
import { buildMemoryDefenseLookup } from "../src/util/memory-defense";
import { installManagedWriteOwnership } from "../src/vault/managed-write-ownership";
import { VaultRegistry } from "../src/vault/registry";
import { openMemoryDb } from "./helpers";
import { managedReviewRegistryFixture } from "./review-fixture";
import { makeTempDir, rmTemp } from "./tmp";

const ISSUER = "https://review.example.invalid";

type Deps = Parameters<typeof wireTransports>[0];
type Live = { wiring?: Awaited<ReturnType<typeof wireTransports>> };
type Bind = MockInstance<typeof serving.serveHono>;

function inbox(port: number, cookie?: string) {
  return new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
    const request = get(
      {
        host: "127.0.0.1",
        port,
        path: "/oauth/review",
        headers: { host: new URL(ISSUER).host, ...(cookie ? { cookie } : {}) },
      },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => resolve({ status: response.statusCode, body }));
        response.on("error", reject);
      },
    );
    request.on("error", reject);
  });
}

function browserConfig(root: string, cacheDir: string) {
  const config = ServerConfigSchema.parse({
    cacheDir,
    vaults: [{ id: "v1", path: root, caseSensitive: true }],
    auth: {
      mode: "jwt",
      requireJti: true,
      resource: `${ISSUER}/mcp`,
      as: { enabled: true, issuer: ISSUER },
    },
    transports: {
      stdio: false,
      http: { enabled: true, host: "127.0.0.1", allowedHosts: [new URL(ISSUER).host] },
    },
  });
  config.transports.http.port = 0;
  return config;
}

async function operatorCookie(config: ReturnType<typeof browserConfig>): Promise<string> {
  const opened = await openOauthDb(config);
  try {
    const now = Date.now();
    const user = claimOperator(opened.db, { username: "operator", passwordHash: "fixture", now });
    if (!user.ok) throw new Error("fixture operator unavailable");
    return `__Host-otc_as=${createSession(opened.db, user.sub, now)}`;
  } finally {
    opened.close();
  }
}

async function expectOrdinaryListener(
  bind: Bind,
  live: Live,
  deps: Deps,
  cookie: string,
): Promise<void> {
  const wiring = await wireTransports(deps);
  live.wiring = wiring;
  const ordinary = await bind.mock.results[0]?.value;
  expect((await inbox(ordinary.port, cookie)).status).toBe(404);
  await wiring.close();
}

async function expectManagedInbox(
  bind: Bind,
  live: Live,
  vaultRegistry: VaultRegistry,
  deps: Deps,
  cookie: string,
): Promise<void> {
  let owned = true;
  installManagedWriteOwnership(vaultRegistry.resolve("v1").root, () => owned);
  const wiring = await wireTransports({ ...deps, managedReviewDeployment: true });
  live.wiring = wiring;
  const managed = await bind.mock.results[1]?.value;
  expect((await inbox(managed.port)).status).toBe(404);
  const page = await inbox(managed.port, cookie);
  expect(page.status).toBe(200);
  expect(page.body).toContain("No pending reviews available.");
  owned = false;
  expect((await inbox(managed.port, cookie)).status).toBe(404);
  owned = true;
  expect((await inbox(managed.port, cookie)).status).toBe(404);
  await wiring.close();
}

async function expectAppAndHistory(
  bind: Bind,
  cookie: string,
  config: ReturnType<typeof browserConfig>,
): Promise<void> {
  const app = bind.mock.calls[1]?.[0];
  expect(
    (
      await app?.request(`${ISSUER}/oauth/review`, {
        headers: { host: new URL(ISSUER).host, cookie },
      })
    )?.status,
  ).toBe(404);
  const history = await openOauthDb(config);
  try {
    expect(history.db.prepare("SELECT COUNT(*) AS n FROM review_audit").get()).toEqual({ n: 0 });
  } finally {
    history.close();
  }
}

it("owns the managed review inbox for the lifetime of the service listener", async () => {
  const root = makeTempDir("managed-review-browser-");
  const cacheDir = makeTempDir("managed-review-browser-cache-");
  const db = openMemoryDb();
  const bind = vi.spyOn(serving, "serveHono");
  const live: Live = {};
  try {
    const config = browserConfig(root, cacheDir);
    const vaultRegistry = new VaultRegistry(config.vaults);
    const acl = new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] });
    const registry = managedReviewRegistryFixture(vaultRegistry, () => acl);
    provisionCacheDb(db);
    const cookie = await operatorCookie(config);
    const deps = {
      config,
      registry,
      vaultRegistry,
      db,
      acl,
      version: "test",
      firstVaultId: "v1",
      memoryDefenseForM1: buildMemoryDefenseLookup(config.vaults),
      jobQueue: new JobQueue(db),
      startTask: () => {},
      metrics: new MetricsRecorder(),
    };
    await expectOrdinaryListener(bind, live, deps, cookie);
    await expectManagedInbox(bind, live, vaultRegistry, deps, cookie);
    await expectAppAndHistory(bind, cookie, config);
  } finally {
    await live.wiring?.close();
    bind.mockRestore();
    db.close();
    rmTemp(cacheDir);
    rmTemp(root);
  }
});
