// The bundled authorization server and the two addresses of a hosted coordination board: it issues,
// exchanges, refreshes and revokes for both, and only while the board is configured.
import { decodeJwt } from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FolderAcl } from "../src/acl";
import { boardResources } from "../src/auth/resource-set";
import { ToolRegistry } from "../src/mcp/registry";
import { createHttpApp } from "../src/transports/http";
import {
  authorize,
  CLIENT_ID,
  cleanupFlows,
  exchange,
  type Flow,
  issue,
  makeFlow,
  mcpPing,
  obtainCode,
  pkce,
  RESOURCE,
  refreshFields,
  revokeCall,
  tokenFields,
} from "./as-flow-harness";
import { ISSUER, Jar, SECRET } from "./as-operator-harness";
import { openMemoryDb } from "./helpers";

const BOARD = "01J0000000000000000000000A";
const OTHER = "01J0000000000000000000000B";
const { home, mcp } = boardResources(RESOURCE, BOARD);

let flow: Flow;
beforeEach(async () => {
  flow = await makeFlow({ boards: [BOARD] });
});
afterEach(cleanupFlows);

const audOf = (token: unknown) => decodeJwt(token as string).aud;
const jtiOf = (token: unknown) => decodeJwt(token as string).jti as string;

describe.each([
  ["home", home, mcp],
  ["MCP endpoint", mcp, home],
])("the %s of a configured board", (_what, resource, sibling) => {
  it("is issued for and refreshed, and its token is not one for /mcp", async () => {
    const first = await issue(flow, { resource });
    expect(audOf(first.access)).toBe(resource);
    expect(await mcpPing(flow, first.access)).toBe(401);
    // The family keeps its address, whether or not the refresh names it.
    const second = await exchange(flow, refreshFields(first.refresh));
    expect([second.res.status, audOf(second.body.access_token)]).toEqual([200, resource]);
    const third = await exchange(
      flow,
      refreshFields(second.body.refresh_token as string, { resource }),
    );
    expect([third.res.status, audOf(third.body.access_token)]).toEqual([200, resource]);
  });

  it("is not exchanged or refreshed for another resource", async () => {
    const { verifier, challenge } = pkce();
    const { code } = await obtainCode(flow, new Jar(), challenge, { resource });
    const { refresh } = await issue(flow, { resource });
    for (const other of [sibling, RESOURCE]) {
      const swapped = await exchange(flow, tokenFields(code, verifier, { resource: other }));
      expect(swapped.body.error, other).toBe("invalid_target");
      const refreshed = await exchange(flow, refreshFields(refresh, { resource: other }));
      expect(refreshed.body.error, other).toBe("invalid_target");
    }
  });

  it("has its access and refresh tokens revoked", async () => {
    const { access, refresh } = await issue(flow, { resource });
    const revoke = (token: string) => revokeCall(flow, { token, client_id: CLIENT_ID });
    expect((await revoke(access)).res.status).toBe(200);
    expect(flow.registry.isRevoked(jtiOf(access))).toBe(true);
    expect((await revoke(refresh)).res.status).toBe(200);
    const after = await exchange(flow, refreshFields(refresh));
    expect([after.res.status, after.body.error]).toEqual([400, "invalid_grant"]);
  });

  it("no longer refreshes once the board is not configured", async () => {
    const { refresh } = await issue(flow, { resource });
    const without = flow.restartWith(SECRET, [OTHER]);
    const refused = await exchange(without, refreshFields(refresh));
    expect([refused.res.status, refused.body.error]).toEqual([400, "invalid_grant"]);
    const named = await exchange(without, refreshFields(refresh, { resource }));
    expect([named.res.status, named.body.error]).toEqual([400, "invalid_target"]);
    // The refusals spent nothing: with the board back, the same token refreshes.
    expect((await exchange(flow, refreshFields(refresh))).res.status).toBe(200);
  });

  it("gives no token for a code once the board is not configured", async () => {
    const { verifier, challenge } = pkce();
    const { code } = await obtainCode(flow, new Jar(), challenge, { resource });
    const without = flow.restartWith(SECRET, []);
    const refused = await exchange(without, tokenFields(code, verifier, { resource: undefined }));
    expect([refused.res.status, refused.body.error]).toEqual([400, "invalid_grant"]);
  });
});

it("the HTTP app issues for the boards it is given, and for none without them", async () => {
  /** Where authorize sends a request for the board's home: on to sign in, or back with an error. */
  const asked = async (boards?: { ids: string[]; fetch: () => Promise<null> }) => {
    const { app, close } = createHttpApp({
      name: "reliquary-tc",
      version: "t",
      registry: new ToolRegistry({ rootResolver: () => undefined }),
      auth: flow.auth,
      db: openMemoryDb(),
      oauthDb: flow.db,
      authRegistry: flow.registry,
      vaultId: "v1",
      acl: new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] }),
      enableDnsRebindingProtection: false,
      boards,
    });
    const { challenge } = pkce();
    const res = await authorize({ ...flow, app }, new Jar(), challenge, { resource: home });
    await close();
    const to = new URL(res.headers.get("location") ?? "", ISSUER);
    return to.searchParams.get("error") ?? to.pathname;
  };
  expect(await asked({ ids: [BOARD], fetch: () => Promise.resolve(null) })).toBe("/oauth/login");
  expect(await asked()).toBe("invalid_target");
});

describe("a resource that is no address of a configured board", () => {
  const unknown = boardResources(RESOURCE, OTHER);
  it.each([
    unknown.home,
    unknown.mcp,
    `${ISSUER}/boards`,
    `${RESOURCE}/boards`,
    `${home}/a2a`,
    `${mcp}/mcp`,
    home.toLowerCase(),
  ])("is refused at authorize, exchange and refresh: %s", async (resource) => {
    const { verifier, challenge } = pkce();
    const asked = await authorize(flow, new Jar(), challenge, { resource });
    const location = new URL(asked.headers.get("location") ?? "", ISSUER);
    expect(location.searchParams.get("error")).toBe("invalid_target");
    const swapped = await exchange(flow, tokenFields("c".repeat(43), verifier, { resource }));
    expect(swapped.body.error).toBe("invalid_target");
    const refreshed = await exchange(flow, refreshFields("r".repeat(43), { resource }));
    expect(refreshed.body.error).toBe("invalid_target");
  });
});
