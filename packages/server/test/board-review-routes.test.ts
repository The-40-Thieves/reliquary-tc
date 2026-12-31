// Held board writes on the review pages, through the real HTTP composition: an admin:board operator
// opens the hold, sees its envelope, approves with a passkey, and the board's identical retry
// commits once. Anything without that operator's session (an agent's bearer token included) gets
// 404 and decides nothing.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BOARD_DECISION_TTL_MS,
  boardApprovalGate,
  decideBoardHold,
  listBoardHolds,
} from "../src/auth/board-approvals";
import { PendingReviewStore } from "../src/auth/review-pending";
import { provisionAuthDb, provisionCacheDb } from "../src/db/provision";
import { openMemoryDb } from "./helpers";
import { enrolledReviewerFixture, reviewHttpApp } from "./review-fixture";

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
  const handle = reviewHttpApp(cache, oauth, rp.origin, {
    store: new PendingReviewStore(oauth),
    active: () => true,
    boardHolds: holds,
  });
  opened.push(handle);
  const browser = {
    host: new URL(rp.origin).host,
    cookie: `__Host-otc_as=${reviewer.sessionId}`,
    origin: rp.origin,
  };
  return { ...reviewer, app: handle.app, close: handle.close, cache, holds, gate, ref, browser };
}

type Fixture = Awaited<ReturnType<typeof composition>>;

const inbox = (f: Fixture, headers: Record<string, string> = f.browser) =>
  f.app.request(`${f.rp.origin}/oauth/review/board`, { headers });

const postPresent = (f: Fixture, csrf: string, body?: ReadableStream) =>
  f.app.request(`${f.rp.origin}/oauth/review/board/present`, {
    method: "POST",
    headers: { ...f.browser, "content-type": "application/x-www-form-urlencoded" },
    body: body ?? new URLSearchParams({ ref: f.ref, csrf }),
    ...(body ? { duplex: "half" } : {}),
  });

const csrfOf = (list: string) => /name="csrf" value="([A-Za-z0-9_-]{43})"/.exec(list)?.[1] ?? "";

/** The page of note reviews, which links to the held board writes. */
const notes = async (f: Fixture) =>
  (await f.app.request(`${f.rp.origin}/oauth/review`, { headers: f.browser })).text();

async function present(f: Fixture): Promise<string> {
  const page = await postPresent(f, csrfOf(await (await inbox(f)).text()));
  expect(page.status).toBe(200);
  return page.text();
}

function decide(f: Fixture, html: string, choice: "approve" | "decline") {
  return async (
    stage: "options" | "finish",
    body: unknown,
    headers: Record<string, string> = f.browser,
  ) => {
    const attribute = `data-${choice}-${stage}="`;
    const at = html.indexOf(attribute);
    const csrf = at < 0 ? "" : html.slice(at + attribute.length, at + attribute.length + 43);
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
    expect(
      f.cache
        .prepare("SELECT caller, args_hash, error_code FROM event_log WHERE event_type = ?")
        .all("board_hold_approved"),
    ).toEqual([{ caller: f.user.sub, args_hash: f.ref, error_code: envelope.board }]);
    expect(f.gate(envelope)).toEqual({ approval: "allow" });
    expect(f.gate(envelope)).toEqual({ approval: "hold", ref: f.ref });
  });

  it("pages the list, oldest first, with the number waiting from each sender", async () => {
    const f = await composition();
    for (const sender of ["bob", "carol"]) {
      for (let i = 0; i < 30; i++) f.gate({ ...envelope, sender, message_id: `m${i}` });
    }
    const get = async (path: string) => {
      const res = await f.app.request(`${f.rp.origin}${path}`, { headers: f.browser });
      return { status: res.status, html: await res.text() };
    };
    const refs = (html: string) =>
      [...html.matchAll(/name="ref" value="([^"]+)"/g)].map((m) => m[1]);

    const first = await get("/oauth/review/board");
    expect(first.html).toContain(`<li>alice on board ${envelope.board}: 1</li>`);
    expect(first.html).toContain(`<li>bob on board ${envelope.board}: 30</li>`);
    expect(first.html).toContain(`<li>carol on board ${envelope.board}: 30</li>`);
    expect(refs(first.html)).toHaveLength(50);
    expect(first.html).not.toContain("First page");
    const next = /<a href="([^"]+)">Next page<\/a>/.exec(first.html)?.[1] ?? "";

    const second = await get(next);
    expect(second.status).toBe(200);
    expect(second.html).toContain('<a href="/oauth/review/board">First page</a>');
    expect(second.html).not.toContain("Next page");
    expect([...refs(first.html), ...refs(second.html)]).toEqual(
      listBoardHolds(f.holds).map((h) => h.ref),
    );

    expect((await get("/oauth/review/board?after=nonsense")).status).toBe(404);
  });

  it("shows a decided write until its retry, with no way to open or decide it", async () => {
    const f = await composition();
    const list = async () => (await inbox(f)).text();
    // Opened before the decision, so its tokens are good ones.
    const opened = await present(f);
    const csrf = csrfOf(await list());
    const { ref: other } = f.gate({ ...envelope, message_id: "m2" }) as { ref: string };
    decideBoardHold(f.holds, f.ref, "allow", { by: "root", how: "cli" });

    const html = await list();
    expect(html).toContain(`<p>card.complete from alice on board ${envelope.board}</p>`);
    expect(html).toMatch(/Approved <time [^>]+>[^<]+<\/time>\. Waits until <time /);
    expect(html).toContain(`<li>alice on board ${envelope.board}: 2, 1 of them decided</li>`);
    // The only form is the undecided write's.
    expect([...html.matchAll(/name="ref" value="([^"]+)"/g)].map((m) => m[1])).toEqual([other]);
    expect((await postPresent(f, csrf)).status).toBe(404);
    expect((await decide(f, opened, "decline")("options", {})).status).toBe(404);

    expect(f.gate(envelope)).toEqual({ approval: "allow" });
    expect(await list()).toContain(`<li>alice on board ${envelope.board}: 1</li>`);
  });

  it.each([
    ["allow", "Approved"],
    ["deny", "Declined"],
  ] as const)("says that an earlier decision (%s) expired unused", async (decision, word) => {
    const f = await composition();
    const t = Date.now() - BOARD_DECISION_TTL_MS;
    decideBoardHold(f.holds, f.ref, decision, { by: "root", how: "cli", now: () => t });
    const said = new RegExp(
      `${word} <time [^>]+>[^<]+</time>, but the sender did not send it again within 24 hours\\. It waits for a new decision\\.`,
    );
    expect(await (await inbox(f)).text()).toMatch(said);
    // It still opens, and can be decided again.
    const html = await present(f);
    expect(html).toMatch(said);
    expect((await decide(f, html, "approve")("options", {})).status).toBe(200);
  });

  it("walks a list of more than eight pages within a minute", async () => {
    const f = await composition();
    for (let s = 0; s < 10; s++) {
      for (let i = 0; i < 50; i++) f.gate({ ...envelope, sender: `s${s}`, message_id: `m${i}` });
    }
    const seen: (string | undefined)[] = [];
    let path: string | undefined = "/oauth/review/board";
    let pages = 0;
    while (path !== undefined) {
      const res: Response = await f.app.request(`${f.rp.origin}${path}`, { headers: f.browser });
      expect(res.status).toBe(200);
      const html = await res.text();
      seen.push(...[...html.matchAll(/name="ref" value="([^"]+)"/g)].map((m) => m[1]));
      path = /<a href="([^"]+)">Next page<\/a>/.exec(html)?.[1];
      pages++;
    }
    expect(pages).toBe(11);
    expect(seen).toEqual(listBoardHolds(f.holds).map((h) => h.ref));
  });

  it("limits an operator's list requests in total, whatever page they ask for", async () => {
    const f = await composition();
    const statuses: number[] = [];
    for (let i = 0; i < 25; i++) {
      const after = `${i}.${"0".repeat(64)}`;
      const res = await f.app.request(`${f.rp.origin}/oauth/review/board?after=${after}`, {
        headers: f.browser,
      });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([...Array.from({ length: 24 }, () => 200), 429]);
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
    expect(await notes(f)).not.toContain("/oauth/review/board");
  });

  it("is linked from the note reviews for an operator who may use it", async () => {
    const link = '<a href="/oauth/review/board">Held board writes</a>';
    expect(await notes(await composition())).toContain(link);
  });

  it("reads no hold for a form that arrives after the pages have closed", async () => {
    const f = await composition();
    const form = new URLSearchParams({ ref: f.ref, csrf: csrfOf(await (await inbox(f)).text()) });
    const { readable, writable } = new TransformStream();
    const answer = postPresent(f, "", readable);
    await new Promise(setImmediate);
    await f.close();
    const read = vi.spyOn(f.holds, "prepare");
    const writer = writable.getWriter();
    await writer.write(new TextEncoder().encode(form.toString()));
    await writer.close();
    expect((await answer).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
  });

  it("is not mounted without the board holds database", async () => {
    const f = await composition();
    const { rp } = f;
    const bare = reviewHttpApp(openMemoryDb(), openMemoryDb(), rp.origin);
    opened.push(bare);
    expect(
      (await bare.app.request(`${rp.origin}/oauth/review/board`, { headers: f.browser })).status,
    ).toBe(404);
  });
});
