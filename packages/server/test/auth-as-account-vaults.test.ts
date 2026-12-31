// The operator-side change of an account's allowed vaults (`users.vaults_allowed`): what it refuses,
// what it reports for the account's live grants before it writes, and that the report matches what
// the token endpoint then does. Every bound here is written by the function under test.
import { decodeJwt } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { changeAccountVaults, readAccountVaults } from "../src/auth/as-account-vaults";
import {
  cleanupFlows,
  exchange,
  issue,
  makeFlow,
  mcpPing,
  refreshFields,
  rows,
} from "./as-flow-harness";

afterEach(cleanupFlows);

type Flow = Awaited<ReturnType<typeof makeFlow>>;
const PERSONAS = {
  author: { vaults: ["v1", "v2"], scopes: ["read:notes", "write:notes"] },
  reader: { vaults: ["v1", "v2"], scopes: ["read:*"] },
};
const TWO = { personas: PERSONAS, vaults: ["v1", "v2"] };
const KNOWN = ["v1", "v2"];

const change = (flow: Flow, vaults: string[] | null, confirmed = false, username = "operator") =>
  changeAccountVaults(flow.db, { username, vaults, knownVaults: KNOWN, confirmed });
const stored = (flow: Flow) =>
  rows<{ vaults_allowed: string | null }>(flow, "SELECT vaults_allowed FROM users")[0]
    ?.vaults_allowed;
const grantRows = (flow: Flow) =>
  rows<{ id: string; vault: string | null; revoked_at: number | null }>(
    flow,
    "SELECT id, vault, revoked_at FROM grants ORDER BY created_at, rowid",
  );
const refresh = (flow: Flow, token: string) => exchange(flow, refreshFields(token));
/** The effects of an applied or held change, or a failure that names the refusal. */
function effects(result: ReturnType<typeof changeAccountVaults>) {
  if (!result.ok) throw new Error(`refused: ${result.reason}`);
  return result.grants.map((g) => ({ effect: g.effect, before: g.before, after: g.after }));
}

describe("reading and refusing", () => {
  it("shows an unbounded account as null and a bounded one as its list", async () => {
    const flow = await makeFlow(TWO);
    expect(readAccountVaults(flow.db, "operator")).toMatchObject({
      username: "operator",
      vaults: null,
    });
    expect(change(flow, ["v2", "v1", "v2"])).toMatchObject({ ok: true, applied: true });
    expect(readAccountVaults(flow.db, "operator")?.vaults).toEqual(["v2", "v1"]);
    expect(stored(flow)).toBe("v2,v1");
  });

  it("refuses an empty list, an unknown vault, an id the column cannot hold, and writes nothing", async () => {
    const flow = await makeFlow(TWO);
    expect(change(flow, [])).toEqual({ ok: false, reason: "empty" });
    expect(change(flow, ["v1", "nope", "gone"])).toEqual({
      ok: false,
      reason: "unknown_vault",
      vaults: ["nope", "gone"],
    });
    expect(
      changeAccountVaults(flow.db, {
        username: "operator",
        vaults: ["two words"],
        knownVaults: ["two words"],
        confirmed: true,
      }),
    ).toEqual({ ok: false, reason: "unrepresentable", vaults: ["two words"] });
    // An id with a line break would read back as two ids, which may both be vaults of the config.
    for (const id of ["v1\nv2", "v1,v2", " v1"]) {
      expect(
        changeAccountVaults(flow.db, {
          username: "operator",
          vaults: [id],
          knownVaults: [id, "v1", "v2"],
          confirmed: true,
        }),
      ).toEqual({ ok: false, reason: "unrepresentable", vaults: [id] });
    }
    expect(stored(flow)).toBeNull();
  });

  it("refuses an unknown user and a disabled one", async () => {
    const flow = await makeFlow(TWO);
    expect(change(flow, ["v1"], true, "nobody")).toEqual({ ok: false, reason: "unknown_user" });
    expect(readAccountVaults(flow.db, "nobody")).toBeUndefined();
    flow.db.prepare("UPDATE users SET disabled_at = 1").run();
    expect(change(flow, ["v1"], true)).toEqual({ ok: false, reason: "unknown_user" });
    expect(change(flow, null, true)).toEqual({ ok: false, reason: "unknown_user" });
    expect(readAccountVaults(flow.db, "operator")).toBeUndefined();
    expect(stored(flow)).toBeNull();
  });
});

describe("a grant whose vault leaves the bound", () => {
  it("is reported as stopping, needs confirmation, and is then refused at refresh without being revoked", async () => {
    const flow = await makeFlow(TWO);
    const first = await issue(flow, {}, { persona: "author", vault: "v2" });
    const before = grantRows(flow);
    expect(before).toMatchObject([{ vault: "v2", revoked_at: null }]);

    const held = change(flow, ["v1"]);
    expect(held).toMatchObject({ ok: true, applied: false, next: ["v1"] });
    expect(effects(held)).toEqual([
      {
        effect: "stops",
        before: { issues: true, vault: "v2" },
        after: { issues: false, reason: "vault" },
      },
    ]);
    expect(stored(flow)).toBeNull();
    const still = await refresh(flow, first.refresh);
    expect(still.res.status).toBe(200);

    const done = change(flow, ["v1"], true);
    expect(done).toMatchObject({ ok: true, applied: true });
    expect(stored(flow)).toBe("v1");
    const refused = await refresh(flow, still.body.refresh_token as string);
    expect(refused.res.status).toBe(400);
    expect(refused.body.error).toBe("invalid_grant");
    expect(grantRows(flow)).toEqual(before);
    // An access token issued before the change is not revoked by it.
    expect(await mcpPing(flow, first.access)).toBe(200);
  });

  it("issues again from the same refresh token once the bound is cleared", async () => {
    const flow = await makeFlow(TWO);
    const first = await issue(flow, {}, { persona: "author", vault: "v2" });
    change(flow, ["v1"], true);
    expect((await refresh(flow, first.refresh)).res.status).toBe(400);

    expect(change(flow, null)).toMatchObject({ ok: true, applied: false });
    expect(stored(flow)).toBe("v1");
    const cleared = change(flow, null, true);
    expect(cleared).toMatchObject({ ok: true, applied: true, next: null });
    expect(effects(cleared)).toEqual([
      {
        effect: "resumes",
        before: { issues: false, reason: "vault" },
        after: { issues: true, vault: "v2" },
      },
    ]);
    expect(stored(flow)).toBeNull();
    const again = await refresh(flow, first.refresh);
    expect(again.res.status).toBe(200);
    expect(decodeJwt(again.body.access_token as string).vault).toBe("v2");
  });

  it("leaves a grant inside the new bound unchanged and needs no confirmation", async () => {
    const flow = await makeFlow(TWO);
    const first = await issue(flow, {}, { persona: "author", vault: "v1" });
    const done = change(flow, ["v1"]);
    expect(done).toMatchObject({ ok: true, applied: true });
    expect(effects(done)).toEqual([
      {
        effect: "unchanged",
        before: { issues: true, vault: "v1" },
        after: { issues: true, vault: "v1" },
      },
    ]);
    expect((await refresh(flow, first.refresh)).res.status).toBe(200);
  });
});

describe("a grant that names no vault", () => {
  it("is rebound to the one allowed vault, only when confirmed, as the next refresh shows", async () => {
    const flow = await makeFlow(TWO);
    const first = await issue(flow);
    expect(grantRows(flow)).toMatchObject([{ vault: null }]);
    expect(decodeJwt(first.access).vault).toBeUndefined();

    expect(change(flow, ["v2"])).toMatchObject({ ok: true, applied: false });
    expect(stored(flow)).toBeNull();
    const done = change(flow, ["v2"], true);
    expect(done).toMatchObject({ ok: true, applied: true });
    expect(effects(done)).toEqual([
      {
        effect: "rebound",
        before: { issues: true, vault: null },
        after: { issues: true, vault: "v2" },
      },
    ]);
    const next = await refresh(flow, first.refresh);
    expect(next.res.status).toBe(200);
    expect(decodeJwt(next.body.access_token as string).vault).toBe("v2");
    expect(grantRows(flow)).toMatchObject([{ vault: null, revoked_at: null }]);

    // Clearing sends it back to a token with no vault claim.
    const cleared = change(flow, null);
    expect(cleared).toMatchObject({ ok: true, applied: false });
    expect(stored(flow)).toBe("v2");
    expect(effects(cleared)).toEqual([
      {
        effect: "rebound",
        before: { issues: true, vault: "v2" },
        after: { issues: true, vault: null },
      },
    ]);
  });

  it("stops under a bound of several vaults, and stays reported as blocked when the bound moves", async () => {
    const flow = await makeFlow(TWO);
    const first = await issue(flow);
    const held = change(flow, ["v1", "v2"]);
    expect(held).toMatchObject({ ok: true, applied: false });
    expect(effects(held)[0]).toMatchObject({ effect: "stops", after: { reason: "vault" } });
    expect(change(flow, ["v1", "v2"], true)).toMatchObject({ ok: true, applied: true });
    expect((await refresh(flow, first.refresh)).res.status).toBe(400);

    flow.db.prepare("UPDATE users SET scopes_allowed = 'admin:*'").run();
    const moved = change(flow, ["v1"]);
    expect(moved).toMatchObject({ ok: true, applied: true });
    expect(effects(moved)[0]).toMatchObject({
      effect: "blocked",
      before: { issues: false, reason: "vault" },
      after: { issues: false, reason: "scopes" },
    });
  });
});

describe("a wildcard grant under a scope bound", () => {
  it("counts a client that holds one scope inside the wildcard: moving the vault stops it, so it needs confirming", async () => {
    const flow = await makeFlow({ ...TWO, scopesSupported: ["read:notes", "read:*"] });
    const wide = await issue(flow, { scope: "read:*" }, { persona: "reader", vault: "v1" });
    flow.db.prepare("UPDATE users SET scopes_allowed = 'read:notes'").run();
    const only = await exchange(flow, refreshFields(wide.refresh, { scope: "read:notes" }));
    expect(only.res.status).toBe(200);

    const held = change(flow, ["v2"]);
    expect(held).toMatchObject({ ok: true, applied: false });
    expect(effects(held)).toEqual([
      {
        effect: "stops",
        before: { issues: true, vault: "v1" },
        after: { issues: false, reason: "vault" },
      },
    ]);
    expect(stored(flow)).toBeNull();
    const next = only.body.refresh_token as string;
    const still = await exchange(flow, refreshFields(next, { scope: "read:notes" }));
    expect(still.res.status).toBe(200);

    expect(change(flow, ["v2"], true)).toMatchObject({ ok: true, applied: true });
    const last = still.body.refresh_token as string;
    const refused = await exchange(flow, refreshFields(last, { scope: "read:notes" }));
    expect(refused.body.error).toBe("invalid_grant");
  });

  it("stays blocked when the scope bound shares nothing with the wildcard", async () => {
    const flow = await makeFlow({ ...TWO, scopesSupported: ["read:notes", "read:*"] });
    await issue(flow, { scope: "read:*" }, { persona: "reader", vault: "v1" });
    flow.db.prepare("UPDATE users SET scopes_allowed = 'write:notes'").run();
    const moved = change(flow, ["v2"]);
    expect(moved).toMatchObject({ ok: true, applied: true });
    expect(effects(moved)[0]?.effect).toBe("blocked");
  });
});

describe("which grants are reported", () => {
  it("lists only the named account's own live grants", async () => {
    const flow = await makeFlow(TWO);
    await issue(flow, {}, { persona: "author", vault: "v2" });
    const [own] = grantRows(flow);
    const insert = flow.db.prepare(
      "INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, vault, created_at, revoked_at) VALUES (?, ?, 'c', 'https://app.example/cb', 'read:notes', 'https://vault.example/mcp', 'v2', 1, ?)",
    );
    insert.run("revoked-own", rows<{ sub: string }>(flow, "SELECT sub FROM users")[0]?.sub, 5);
    flow.db
      .prepare(
        "INSERT INTO users (sub, username, password_hash, created_at) VALUES ('other', 'second', 'test-placeholder', 1)",
      )
      .run();
    insert.run("of-another", "other", null);

    const held = change(flow, ["v1"]);
    if (!held.ok) throw new Error(held.reason);
    expect(held.grants.map((g) => g.id)).toEqual([own?.id]);
    expect(held.applied).toBe(false);
    const second = change(flow, ["v1"], false, "second");
    if (!second.ok) throw new Error(second.reason);
    expect(second.grants.map((g) => g.id)).toEqual(["of-another"]);
    // A confirmed change writes the named account's row and no other.
    expect(change(flow, ["v1"], true, "second")).toMatchObject({ ok: true, applied: true });
    expect(
      rows<{ vaults_allowed: string | null }>(
        flow,
        "SELECT vaults_allowed FROM users ORDER BY username",
      ),
    ).toEqual([{ vaults_allowed: null }, { vaults_allowed: "v1" }]);
  });
});
