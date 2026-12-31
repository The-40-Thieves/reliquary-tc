// The bundled authorization server and the two addresses of a hosted coordination board: it issues,
// exchanges, refreshes and revokes for both, and only while the board is configured.
import { decodeJwt } from "jose";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildJwtVerifier } from "../src/auth/jwt-boot";
import { boardResources } from "../src/auth/resource-set";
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
import { appWith, BOARD, OTHER } from "./boards-harness";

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

  it.each([
    ["with another board", [OTHER]],
    ["without boards", []],
  ])("is a vault endpoint's own when that is its auth.resource, %s", async (_with, boards) => {
    const { access } = await issue(flow, { resource });
    // auth.audience is for other tokens: it does not replace the resource these are bound to.
    for (const audience of [undefined, "reliquary", ["reliquary", RESOURCE]]) {
      const auth = { ...flow.auth, resource, audience };
      const verifier = buildJwtVerifier(auth, flow.registry, flow.db, boards);
      const verified = await verifier?.verify(access as string);
      expect(verified?.asResource, String(audience)).toBe(resource);
    }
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

  it("has its access token revoked while the board is not configured", async () => {
    const { access } = await issue(flow, { resource });
    const without = flow.restartWith(SECRET, []);
    const { res } = await revokeCall(without, { token: access, client_id: CLIENT_ID });
    expect([res.status, flow.registry.isRevoked(jtiOf(access))]).toEqual([200, true]);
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
  const asked = async (ids?: string[]) => {
    const fetch = () => Promise.resolve(null);
    const boards = ids && { ids, fetch, scopes: () => [], personasAt: () => undefined };
    const stores = { registry: flow.registry, oauthDb: flow.db };
    const { app, close } = appWith(flow.auth, boards, stores);
    const { challenge } = pkce();
    const res = await authorize({ ...flow, app }, new Jar(), challenge, { resource: home });
    await close();
    const to = new URL(res.headers.get("location") ?? "", ISSUER);
    return to.searchParams.get("error") ?? to.pathname;
  };
  expect(await asked([BOARD])).toBe("/oauth/login");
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
