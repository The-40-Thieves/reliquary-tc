// Held board writes on the review pages, through the real HTTP composition: an admin:board operator
// opens the hold, sees its envelope, approves with a passkey, and the board's identical retry
// commits once. Anything without that operator's session (an agent's bearer token included) gets
// 404 and decides nothing.
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it } from "vitest";
import { FolderAcl } from "../src/acl";
import { boardApprovalGate, listBoardHolds } from "../src/auth/board-approvals";
import { PendingReviewStore } from "../src/auth/review-pending";
import { provisionAuthDb, provisionCacheDb } from "../src/db/provision";
import { ToolRegistry } from "../src/mcp/registry";
import { createHttpApp, type HttpApp } from "../src/transports/http";
import { openMemoryDb } from "./helpers";
import { enrolledReviewerFixture } from "./review-fixture";

const envelope = {
  board: "01JF0000000000000000000000",
  sender: "alice",
  recipient: "bob",
  message_id: "m1",
  kind: "card.complete",
  payload: { card_id: "T", note: "ship it" },
};

const opened: { close(): unknown }[] = [];
afterEach(async () => {
  for (const handle of opened.splice(0).reverse()) await handle.close();
});

async function composition(scopes: string | null = "admin:board") {
  const now = Date.now();
  const oauth = openMemoryDb();
  const cache = openMemoryDb();
  const holds = openMemoryDb();
  opened.push(oauth, cache, holds);
  provisionCacheDb(cache);
  provisionAuthDb(holds);
  const reviewer = await enrolledReviewerFixture(oauth, now);
  oauth.prepare("UPDATE users SET scopes_allowed = ? WHERE sub = ?").run(scopes, reviewer.user.sub);
  const gate = boardApprovalGate(holds, { holdKinds: () => ["card.complete"] });
  const { ref } = gate(envelope) as { ref: string };
  const { rp } = reviewer;
  const handle: HttpApp = createHttpApp({
    name: "board-review-fixture",
    version: "test",
    registry: new ToolRegistry({ rootResolver: () => undefined }),
    auth: ServerConfigSchema.shape.auth.parse({
      mode: "jwt",
      requireJti: true,
      resource: `${rp.origin}/mcp`,
      as: { enabled: true, issuer: rp.origin },
    }),
    db: cache,
    oauthDb: oauth,
    vaultId: "main",
    acl: new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] }),
    privateReviewBrowser: {
      store: new PendingReviewStore(oauth),
      active: () => true,
      boardHolds: holds,
    },
  });
  opened.push(handle);
  const browser = {
    host: new URL(rp.origin).host,
    cookie: `__Host-otc_as=${reviewer.sessionId}`,
    origin: rp.origin,
  };
  return { ...reviewer, app: handle.app, holds, gate, ref, browser };
}

type Fixture = Awaited<ReturnType<typeof composition>>;

const inbox = (f: Fixture, headers: Record<string, string> = f.browser) =>
  f.app.request(`${f.rp.origin}/oauth/review/board`, { headers });

async function present(f: Fixture): Promise<string> {
  const list = await (await inbox(f)).text();
  const csrf = /name="csrf" value="([A-Za-z0-9_-]{43})"/.exec(list)?.[1] ?? "";
  const page = await f.app.request(`${f.rp.origin}/oauth/review/board/present`, {
    method: "POST",
    headers: { ...f.browser, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ref: f.ref, csrf }),
  });
  expect(page.status).toBe(200);
  return page.text();
}

function decide(f: Fixture, html: string, choice: "approve" | "decline") {
  return async (
    stage: "options" | "finish",
    body: unknown,
    headers: Record<string, string> = f.browser,
  ) => {
    const csrf = new RegExp(`data-${choice}-${stage}="([A-Za-z0-9_-]{43})"`).exec(html)?.[1] ?? "";
    return f.app.request(`${f.rp.origin}/oauth/review/board/${choice}/${stage}`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        "x-review-csrf": csrf,
        "x-review-handle": f.ref,
      },
      body: JSON.stringify(body),
    });
  };
}

describe("/oauth/review/board", () => {
  it("lists a held write, shows its envelope, and an approval lets the retry commit once", async () => {
    const f = await composition();
    const list = await inbox(f);
    expect(list.status).toBe(200);
    expect(await list.text()).toContain("card.complete from alice");

    const html = await present(f);
    expect(html).toContain("ship it");
    expect(html).toContain('data-endpoint="/oauth/review/board"');
    expect(html).toContain(f.ref);

    const request = decide(f, html, "approve");
    const options = await request("options", {});
    expect(options.status).toBe(200);
    const assertion = f.authenticator.assert(
      (await options.json()) as Parameters<typeof f.authenticator.assert>[0],
    );
    const finished = await request("finish", { response: assertion });
    expect(finished.status).toBe(200);
    expect(await finished.json()).toEqual({ state: "approved" });

    expect(listBoardHolds(f.holds, { all: true })[0]?.decidedBy).toBe(f.user.sub);
    expect(f.gate(envelope)).toEqual({ approval: "allow" });
    expect(f.gate(envelope)).toEqual({ approval: "hold", ref: f.ref });
  });

  it("refuses an agent's bearer token: no session, 404, nothing decided", async () => {
    const f = await composition();
    const html = await present(f);
    const bearer = {
      host: f.browser.host,
      origin: f.browser.origin,
      authorization: "Bearer agent-token",
    };
    expect((await inbox(f, bearer)).status).toBe(404);
    const request = decide(f, html, "approve");
    expect((await request("options", {}, bearer)).status).toBe(404);
    expect(listBoardHolds(f.holds)[0]?.decision).toBeNull();
  });

  it("is not offered to an operator without admin:board", async () => {
    const f = await composition("read:notes write:notes");
    expect((await inbox(f)).status).toBe(404);
  });

  it("is not mounted without the board holds database", async () => {
    const f = await composition();
    const { rp } = f;
    const bare = createHttpApp({
      name: "no-board",
      version: "test",
      registry: new ToolRegistry({ rootResolver: () => undefined }),
      auth: ServerConfigSchema.shape.auth.parse({
        mode: "jwt",
        requireJti: true,
        resource: `${rp.origin}/mcp`,
        as: { enabled: true, issuer: rp.origin },
      }),
      db: openMemoryDb(),
      oauthDb: openMemoryDb(),
      vaultId: "main",
      acl: new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] }),
    });
    opened.push(bare);
    expect(
      (await bare.app.request(`${rp.origin}/oauth/review/board`, { headers: f.browser })).status,
    ).toBe(404);
  });
});
