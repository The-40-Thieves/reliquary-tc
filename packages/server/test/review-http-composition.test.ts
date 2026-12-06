import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { expect, it, vi } from "vitest";
import { FolderAcl } from "../src/acl";
import { claimOperator, createSession } from "../src/auth/as-operator-store";
import { PendingReviewStore } from "../src/auth/review-pending";
import { provisionCacheDb, provisionOauthDb } from "../src/db/provision";
import { ToolRegistry } from "../src/mcp/registry";
import { createHttpApp, startHttp } from "../src/transports/http";
import * as serving from "../src/transports/serve";
import { openMemoryDb } from "./helpers";

const ISSUER = "https://review.example";

type Db = ReturnType<typeof openMemoryDb>;
type HttpApp = ReturnType<typeof createHttpApp>["app"];
type Headers = { host: string; cookie: string };

function operatorHeaders(oauthDb: Db, now: number): Headers {
  const user = claimOperator(oauthDb, { username: "operator", passwordHash: "fixture", now });
  if (!user.ok) throw new Error("fixture account unavailable");
  const session = createSession(oauthDb, user.sub, now);
  return { host: "review.example", cookie: `__Host-otc_as=${session}` };
}

async function expectRouteGating(ordinary: HttpApp, privateApp: HttpApp, headers: Headers) {
  expect((await ordinary.request(`${ISSUER}/oauth/review`, { headers })).status).toBe(404);
  const inbox = await privateApp.request(`${ISSUER}/oauth/review`, { headers });
  expect(inbox.status).toBe(200);
  expect(inbox.headers.get("cache-control")).toBe("no-store");
  expect(await inbox.text()).toContain("No pending reviews available.");
  expect(
    (
      await privateApp.request(`${ISSUER}/oauth/review`, {
        headers: { host: "review.example" },
      })
    ).status,
  ).toBe(404);
  expect(
    (
      await privateApp.request(`${ISSUER}/oauth/review`, {
        headers: { ...headers, host: "other.example" },
      })
    ).status,
  ).toBe(404);
  const account = await privateApp.request(`${ISSUER}/oauth/account`, { headers });
  expect(account.status).toBe(200);
  expect(await account.text()).toContain('href="/oauth/review"');
  expect(await (await privateApp.request(`${ISSUER}/oauth/login`, { headers })).text()).toContain(
    'href="/oauth/review"',
  );
  expect(
    await (await ordinary.request(`${ISSUER}/oauth/account`, { headers })).text(),
  ).not.toContain('href="/oauth/review"');
}

async function expectUnavailable(privateApp: HttpApp, headers: Headers) {
  expect((await privateApp.request(`${ISSUER}/oauth/review`, { headers })).status).toBe(404);
  expect(
    await (await privateApp.request(`${ISSUER}/oauth/account`, { headers })).text(),
  ).not.toContain('href="/oauth/review"');
}

async function expectFailedBindReleases(
  opts: Omit<Parameters<typeof startHttp>[0], "host" | "port" | "privateReviewBrowser">,
  oauthDb: Db,
  headers: Headers,
) {
  const failedStore = new PendingReviewStore(oauthDb);
  const bind = vi.spyOn(serving, "serveHono").mockRejectedValueOnce(new Error("bind failed"));
  try {
    await expect(
      startHttp({
        ...opts,
        host: "127.0.0.1",
        port: 0,
        privateReviewBrowser: { store: failedStore, active: () => true },
      }),
    ).rejects.toThrow("bind failed");
    const failedApp = bind.mock.calls[0]?.[0];
    expect((await failedApp?.request(`${ISSUER}/oauth/review`, { headers }))?.status).toBe(404);
  } finally {
    bind.mockRestore();
    failedStore.close(Date.now());
  }
}

it("composes private browser routes with the existing AS session only by explicit internal opt-in", async () => {
  const db = openMemoryDb();
  const oauthDb = openMemoryDb();
  provisionCacheDb(db);
  provisionOauthDb(oauthDb);
  const headers = operatorHeaders(oauthDb, Date.now());
  const auth = ServerConfigSchema.shape.auth.parse({
    mode: "jwt",
    requireJti: true,
    resource: `${ISSUER}/mcp`,
    as: { enabled: true, issuer: ISSUER },
  });
  const reviews = new PendingReviewStore(oauthDb);
  const opts = {
    name: "review-test",
    version: "test",
    registry: new ToolRegistry({ rootResolver: () => undefined }),
    auth,
    db,
    oauthDb,
    vaultId: "v1",
    acl: new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] }),
  };
  const gate = { active: true };
  const ordinary = createHttpApp(opts);
  const privateApp = createHttpApp({
    ...opts,
    privateReviewBrowser: { store: reviews, active: () => gate.active },
  });
  try {
    await expectRouteGating(ordinary.app, privateApp.app, headers);
    gate.active = false;
    await expectUnavailable(privateApp.app, headers);
    gate.active = true;
    await privateApp.close();
    await expectUnavailable(privateApp.app, headers);
    await expectFailedBindReleases(opts, oauthDb, headers);
    expect(oauthDb.prepare("SELECT COUNT(*) AS n FROM review_audit").get()).toEqual({ n: 0 });
  } finally {
    await privateApp.close();
    await ordinary.close();
    reviews.close(Date.now());
    oauthDb.close();
    db.close();
  }
});
