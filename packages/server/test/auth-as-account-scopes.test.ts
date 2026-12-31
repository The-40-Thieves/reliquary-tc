// The operator-side change of an account's allowed scopes (`users.scopes_allowed`): what it refuses,
// what it reports for the account's live grants before it writes, and that the report matches what
// the token endpoint then does. Every bound here is written by the function under test.
import { afterEach, describe, expect, it } from "vitest";
import { changeAccountScopes, readAccountScopes } from "../src/auth/as-account-scopes";
import { mayDecideBoardHolds } from "../src/auth/board-review";
import {
  cleanupFlows,
  exchange,
  type Flow,
  issue,
  LOOPBACK_CLIENT,
  makeFlow,
  mcpPing,
  refreshFields,
  rows,
} from "./as-flow-harness";

afterEach(cleanupFlows);

const READ_WRITE = { scope: "read:notes write:notes" };
const change = (flow: Flow, scopes: string[] | null, confirmed = false, username = "operator") =>
  changeAccountScopes(flow.db, { username, scopes, confirmed });
const stored = (flow: Flow) =>
  rows<{ scopes_allowed: string | null }>(flow, "SELECT scopes_allowed FROM users")[0]
    ?.scopes_allowed;
const grantRows = (flow: Flow) =>
  rows<{ id: string; scope: string; revoked_at: number | null }>(
    flow,
    "SELECT id, scope, revoked_at FROM grants ORDER BY created_at, rowid",
  );
const subOf = (flow: Flow, username = "operator") =>
  rows<{ sub: string }>(flow, "SELECT sub FROM users WHERE username = ?", username)[0]?.sub ?? "";
const refresh = (flow: Flow, token: unknown, over: Record<string, string> = {}) =>
  exchange(flow, refreshFields(token as string | undefined, over));
/** What an applied or held change says of each live grant, or a failure that names the refusal. */
function effects(result: ReturnType<typeof changeAccountScopes>) {
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result.grants.map(({ effect, lost, gained }) => ({ effect, lost, gained }));
}

describe("reading and refusing", () => {
  it("reads back what it set, without duplicates, and null after a clear", async () => {
    const flow = await makeFlow();
    expect(readAccountScopes(flow.db, "operator")).toEqual({
      sub: subOf(flow),
      username: "operator",
      scopes: null,
    });
    const list = ["read:notes", "write:*", "*", "admin:board"];
    expect(change(flow, [...list, "read:notes"])).toMatchObject({
      ok: true,
      applied: true,
      next: list,
    });
    expect(stored(flow)).toBe(list.join(","));
    expect(readAccountScopes(flow.db, "operator")?.scopes).toEqual(list);
    expect(change(flow, null)).toMatchObject({ ok: true, applied: true, next: null });
    expect(stored(flow)).toBeNull();
    expect(readAccountScopes(flow.db, "operator")?.scopes).toBeNull();
  });

  it("refuses an empty list and writes nothing", async () => {
    const flow = await makeFlow();
    expect(change(flow, [], true)).toEqual({ ok: false, reason: "empty" });
    expect(stored(flow)).toBeNull();
  });

  it("refuses anything but a fully qualified scope, a whole family or *, and names it", async () => {
    const flow = await makeFlow();
    for (const bad of [
      "",
      "read",
      "read:",
      ":notes",
      "Read:notes",
      "nope:notes",
      "*:notes",
      "read:no*",
      "read:**",
      "read:notes,write:notes",
      "read:notes write:notes",
      " read:notes",
      "read:notes\n",
      "read:notes\u0000",
      "read:no\u200btes",
    ]) {
      expect(change(flow, ["read:notes", bad], true), JSON.stringify(bad)).toEqual({
        ok: false,
        reason: "bad_scope",
        scopes: [bad],
      });
    }
    expect(stored(flow)).toBeNull();
  });

  it("refuses an unknown user and a disabled one", async () => {
    const flow = await makeFlow();
    expect(change(flow, ["*"], true, "nobody")).toEqual({ ok: false, reason: "unknown_user" });
    expect(readAccountScopes(flow.db, "nobody")).toBeUndefined();
    flow.db.prepare("UPDATE users SET disabled_at = 1").run();
    expect(change(flow, ["*"], true)).toEqual({ ok: false, reason: "unknown_user" });
    expect(change(flow, null, true)).toEqual({ ok: false, reason: "unknown_user" });
    expect(readAccountScopes(flow.db, "operator")).toBeUndefined();
    expect(stored(flow)).toBeNull();
  });
});

describe("a grant that loses a scope", () => {
  it("needs confirmation, then refreshes with the scopes that are left, and is not edited", async () => {
    const flow = await makeFlow();
    const first = await issue(flow, READ_WRITE);
    const before = grantRows(flow);

    const held = change(flow, ["read:notes"]);
    expect(held).toMatchObject({ ok: true, applied: false, next: ["read:notes"] });
    expect(effects(held)).toEqual([{ effect: "narrows", lost: ["write:notes"], gained: [] }]);
    expect(stored(flow)).toBeNull();
    const still = await refresh(flow, first.refresh);
    expect(still.body.scope).toBe("read:notes write:notes");

    expect(change(flow, ["read:notes"], true)).toMatchObject({ ok: true, applied: true });
    expect(stored(flow)).toBe("read:notes");
    const less = await refresh(flow, still.body.refresh_token);
    expect([less.res.status, less.body.scope]).toEqual([200, "read:notes"]);
    expect(grantRows(flow)).toEqual(before);

    // Clearing gives the scope back, which also changes what the grant issues.
    const cleared = change(flow, null);
    expect(cleared).toMatchObject({ ok: true, applied: false });
    expect(effects(cleared)).toEqual([{ effect: "widens", lost: [], gained: ["write:notes"] }]);
    expect(stored(flow)).toBe("read:notes");
    expect(change(flow, null, true)).toMatchObject({ ok: true, applied: true });
    const again = await refresh(flow, less.body.refresh_token);
    expect(again.body.scope).toBe("read:notes write:notes");
  });

  it("is reported as narrowing when it loses one scope and regains another", async () => {
    const flow = await makeFlow();
    await issue(flow, READ_WRITE);
    change(flow, ["read:notes"], true);
    expect(effects(change(flow, ["write:notes"]))).toEqual([
      { effect: "narrows", lost: ["read:notes"], gained: ["write:notes"] },
    ]);
    expect(stored(flow)).toBe("read:notes");
  });

  it("loses a wildcard scope whole when the bound covers only part of it", async () => {
    const flow = await makeFlow();
    await issue(flow, { scope: "read:* write:notes" });
    expect(effects(change(flow, ["read:notes", "write:*"]))).toEqual([
      { effect: "narrows", lost: ["read:*"], gained: [] },
    ]);
  });
});

describe("a grant that joins two sign-ins of one client", () => {
  it("is reported once, and each refresh token keeps only what its own sign-in held", async () => {
    const flow = await makeFlow();
    const reading = await issue(flow, { scope: "read:notes" });
    const writing = await issue(flow, { scope: "write:notes" });
    expect(grantRows(flow)).toMatchObject([{ scope: "read:notes write:notes" }]);

    const done = change(flow, ["read:notes"], true);
    expect(effects(done)).toEqual([{ effect: "narrows", lost: ["write:notes"], gained: [] }]);
    expect((await refresh(flow, reading.refresh)).body.scope).toBe("read:notes");
    expect((await refresh(flow, writing.refresh)).body.error).toBe("invalid_grant");
  });
});

describe("a grant whose wildcard covers more than a sign-in holds", () => {
  const NARROWED = [{ effect: "narrows", lost: ["read:*"], gained: [] }];
  /** A second sign-in that reuses the first one's consent, so the grant row keeps its scopes. */
  const again = (flow: Flow, scope: string) => issue(flow, { scope }, { remembered: "1" });
  /** From a bound of read:notes to one without it: held back, then applied, and `token` is refused. */
  const stopsOnlyWhenConfirmed = async (flow: Flow, token: unknown, over = {}) => {
    const held = change(flow, ["write:notes"]);
    expect(held).toMatchObject({ ok: true, applied: false });
    expect(effects(held)).toEqual([{ effect: "stops", lost: ["read:notes"], gained: [] }]);
    expect(stored(flow)).toBe("read:notes");
    const still = await refresh(flow, token, over);
    expect(still.res.status).toBe(200);
    expect(change(flow, ["write:notes"], true)).toMatchObject({ ok: true, applied: true });
    const refused = await refresh(flow, still.body.refresh_token, over);
    expect([refused.res.status, refused.body.error]).toEqual([400, "invalid_grant"]);
  };

  for (const remembered of ["silent", "confirm"]) {
    it(`needs confirmation to stop a remembered sign-in for one scope of read:* (${remembered})`, async () => {
      const flow = await makeFlow({ as: { consent: { remembered } } });
      await issue(flow, { scope: "read:*" });
      const narrow = await again(flow, "read:notes");
      expect(grantRows(flow)).toMatchObject([{ scope: "read:*" }]);

      const first = change(flow, ["read:notes"], true);
      expect(effects(first)).toEqual(NARROWED);
      expect(first).toMatchObject({
        grants: [{ after: { issues: true, scopes: ["read:notes"] } }],
      });
      const kept = await refresh(flow, narrow.refresh);
      expect([kept.res.status, kept.body.scope]).toEqual([200, "read:notes"]);
      await stopsOnlyWhenConfirmed(flow, kept.body.refresh_token);
    });
  }

  it("needs confirmation to stop a refresh that names one scope of read:*", async () => {
    const flow = await makeFlow();
    const wide = await issue(flow, { scope: "read:*" });
    expect(effects(change(flow, ["read:notes"], true))).toEqual(NARROWED);
    // The wildcard as a whole is refused; the part the bound allows is issued when it is named.
    expect((await refresh(flow, wide.refresh)).body.error).toBe("invalid_grant");
    const named = await refresh(flow, wide.refresh, { scope: "read:notes" });
    expect([named.res.status, named.body.scope]).toEqual([200, "read:notes"]);
    await stopsOnlyWhenConfirmed(flow, named.body.refresh_token, { scope: "read:notes" });
  });

  it("reports the part of a wildcard that is lost while another scope is kept", async () => {
    const flow = await makeFlow();
    await issue(flow, { scope: "read:* write:notes" });
    const narrow = await again(flow, "read:notes");
    expect(grantRows(flow)).toMatchObject([{ scope: "read:* write:notes" }]);
    change(flow, ["read:notes", "write:notes"], true);
    const kept = await refresh(flow, narrow.refresh);
    expect(kept.res.status).toBe(200);

    const held = change(flow, ["write:notes"]);
    expect(held).toMatchObject({ ok: true, applied: false });
    expect(effects(held)).toEqual([{ effect: "narrows", lost: ["read:notes"], gained: [] }]);
    expect(change(flow, ["write:notes"], true)).toMatchObject({ ok: true, applied: true });
    expect((await refresh(flow, kept.body.refresh_token)).body.error).toBe("invalid_grant");

    // Back to the whole family: it regains read:*, and nothing it had is reported as lost.
    change(flow, ["read:notes", "write:notes"], true);
    expect(effects(change(flow, ["read:*", "write:notes"]))).toEqual([
      { effect: "widens", lost: [], gained: ["read:*"] },
    ]);
  });

  it("is unchanged when the bound names a scope inside a wildcard that it also keeps", async () => {
    const flow = await makeFlow();
    await issue(flow, { scope: "admin:* read:notes" });
    await issue(flow, {
      scope: "read:* read:notes",
      client_id: LOOPBACK_CLIENT,
      redirect_uri: "http://127.0.0.1/callback",
    });
    const same = { effect: "unchanged", lost: [], gained: [] };
    for (const list of [
      ["*", "admin:board"],
      ["read:*", "admin:*", "admin:board", "read:notes"],
    ]) {
      const done = change(flow, list);
      expect(done).toMatchObject({ ok: true, applied: true });
      expect(effects(done), list.join()).toEqual([same, same]);
      // Each scope is named once, and not beside a wildcard that covers it.
      expect(done).toMatchObject({
        grants: [
          { after: { scopes: ["admin:*", "read:notes"] } },
          { after: { scopes: ["read:*"] } },
        ],
      });
    }
  });
});

describe("a grant of one resource in every family", () => {
  it("needs confirmation to stop a refresh that names the part the bound allows", async () => {
    const flow = await makeFlow({ scopesSupported: ["*:notes"] });
    const wide = await issue(flow, { scope: "*:notes" });
    expect(grantRows(flow)).toMatchObject([{ scope: "*:notes" }]);
    const reading = change(flow, ["read:*"], true);
    expect(effects(reading)).toEqual([{ effect: "narrows", lost: ["*:notes"], gained: [] }]);
    expect(reading).toMatchObject({
      grants: [{ after: { issues: true, scopes: ["read:notes"] } }],
    });
    const named = await refresh(flow, wide.refresh, { scope: "read:notes" });
    expect([named.res.status, named.body.scope]).toEqual([200, "read:notes"]);

    const held = change(flow, ["write:*"]);
    expect(held).toMatchObject({ ok: true, applied: false });
    expect(effects(held)).toEqual([
      { effect: "narrows", lost: ["read:notes"], gained: ["write:notes"] },
    ]);
    expect(stored(flow)).toBe("read:*");
    expect(change(flow, ["write:*"], true)).toMatchObject({ ok: true, applied: true });
    const refused = await refresh(flow, named.body.refresh_token, { scope: "read:notes" });
    expect([refused.res.status, refused.body.error]).toEqual([400, "invalid_grant"]);
  });
});

describe("a grant that stops and resumes", () => {
  it("is refused at refresh while no scope is left, and issues again after a clear", async () => {
    const flow = await makeFlow();
    const first = await issue(flow, READ_WRITE);
    const before = grantRows(flow);

    const held = change(flow, ["admin:board"]);
    expect(held).toMatchObject({ ok: true, applied: false });
    expect(effects(held)).toEqual([
      { effect: "stops", lost: ["read:notes", "write:notes"], gained: [] },
    ]);
    expect(stored(flow)).toBeNull();
    expect(change(flow, ["admin:board"], true)).toMatchObject({ ok: true, applied: true });
    const refused = await refresh(flow, first.refresh);
    expect([refused.res.status, refused.body.error]).toEqual([400, "invalid_grant"]);
    expect(grantRows(flow)).toEqual(before);
    // An access token issued before the change is not revoked by it.
    expect(await mcpPing(flow, first.access)).toBe(200);

    const cleared = change(flow, null);
    expect(cleared).toMatchObject({ ok: true, applied: false });
    expect(effects(cleared)).toEqual([
      { effect: "resumes", lost: [], gained: ["read:notes", "write:notes"] },
    ]);
    expect(stored(flow)).toBe("admin:board");
    expect(change(flow, null, true)).toMatchObject({ ok: true, applied: true });
    expect((await refresh(flow, first.refresh)).body.scope).toBe("read:notes write:notes");
  });

  it("is reported as blocked, needing no confirmation, when it does not issue either way", async () => {
    const flow = await makeFlow();
    await issue(flow, READ_WRITE);
    change(flow, ["admin:board"], true);
    const moved = change(flow, ["admin:vault"]);
    expect(moved).toMatchObject({ ok: true, applied: true });
    expect(effects(moved)).toEqual([{ effect: "blocked", lost: [], gained: [] }]);

    // The account's allowed vaults can block a grant too, whatever its scopes.
    flow.db.prepare("UPDATE users SET vaults_allowed = 'v1,v2'").run();
    const cleared = change(flow, null);
    expect(cleared).toMatchObject({
      ok: true,
      applied: true,
      grants: [{ effect: "blocked", after: { issues: false, reason: "vault" } }],
    });
  });
});

describe("deciding held board writes", () => {
  it("is allowed after a list that names admin:board, and not after a clear", async () => {
    const flow = await makeFlow();
    const sub = subOf(flow);
    expect(mayDecideBoardHolds(flow.db, sub)).toBe(false);
    change(flow, ["read:notes", "admin:board"]);
    expect(mayDecideBoardHolds(flow.db, sub)).toBe(true);
    change(flow, null);
    expect(mayDecideBoardHolds(flow.db, sub)).toBe(false);
    // A wildcard does not stand for it.
    for (const wide of ["*", "admin:*"]) {
      change(flow, [wide]);
      expect(mayDecideBoardHolds(flow.db, sub), wide).toBe(false);
    }
  });

  it("can be added with * and leaves every existing grant as it was", async () => {
    const flow = await makeFlow();
    const first = await issue(flow, { scope: "read:notes write:* admin:vault" });
    await issue(flow, {
      scope: "read:*",
      client_id: LOOPBACK_CLIENT,
      redirect_uri: "http://127.0.0.1/callback",
    });
    const done = change(flow, ["*", "admin:board"]);
    expect(done).toMatchObject({ ok: true, applied: true });
    const same = { effect: "unchanged", lost: [], gained: [] };
    expect(effects(done)).toEqual([same, same]);
    expect(mayDecideBoardHolds(flow.db, subOf(flow))).toBe(true);
    const next = await refresh(flow, first.refresh);
    expect(next.body.scope).toBe("read:notes write:* admin:vault");
    expect(effects(change(flow, null))).toEqual([same, same]);
    expect(stored(flow)).toBeNull();
  });
});

describe("which grants are reported", () => {
  it("lists only the named account's own live grants, and writes only its row", async () => {
    const flow = await makeFlow();
    await issue(flow, READ_WRITE);
    const [own] = grantRows(flow);
    const insert = flow.db.prepare(
      "INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, created_at, revoked_at) VALUES (?, ?, 'c', 'https://app.example/cb', 'write:notes', 'https://vault.example/mcp', 1, ?)",
    );
    insert.run("revoked-own", subOf(flow), 5);
    flow.db
      .prepare(
        "INSERT INTO users (sub, username, password_hash, created_at) VALUES ('other', 'second', 'test-placeholder', 1)",
      )
      .run();
    insert.run("of-another", "other", null);

    const first = change(flow, ["read:notes"]);
    const second = change(flow, ["read:notes"], true, "second");
    if (!first.ok || !second.ok) throw new Error("refused");
    expect(first.grants.map((g) => g.id)).toEqual([own?.id]);
    expect(second.grants.map((g) => g.id)).toEqual(["of-another"]);
    expect(
      rows(flow, "SELECT username, scopes_allowed AS allowed FROM users ORDER BY username"),
    ).toEqual([
      { username: "operator", allowed: null },
      { username: "second", allowed: "read:notes" },
    ]);
  });
});
