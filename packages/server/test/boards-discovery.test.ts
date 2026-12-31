// Signing in to a hosted coordination board: the metadata of its two addresses, the consent page that
// offers the personas with a role there, and what a remembered consent covers. The real HTTP app and
// the bundled authorization server, with a stand-in for the board package's host.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { decodeJwt } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { FolderAcl } from "../src/acl";
import { boardResources } from "../src/auth/resource-set";
import {
  authorize,
  cleanupFlows,
  codeOf,
  consentPage,
  consentPost,
  exchange,
  type Flow,
  handleOf,
  issue,
  loginFor,
  makeFlow,
  obtainCode,
  pkce,
  refreshFields,
  rows,
  tokenFields,
} from "./as-flow-harness";
import { get, ISSUER, Jar, RESOURCE } from "./as-operator-harness";
import { fetchFor, resourceMetadataOf, signInAt } from "./as-sdk-client";
import { appWith, atBoard, BOARD, boardServer, hostedBoard, OTHER } from "./boards-harness";

afterEach(cleanupFlows);

const { home, mcp } = boardResources(RESOURCE, BOARD);
const other = boardResources(RESOURCE, OTHER);
const WELL_KNOWN = `${ISSUER}/.well-known/oauth-protected-resource`;
const BOTH = "read:notes write:notes";
const hosted = [hostedBoard(BOARD, "v1"), hostedBoard(OTHER, "v1")];

/** A rule that asks for a scope of its own in the boards' folder. */
const RULED = new FolderAcl({
  readOnly: false,
  defaultScopes: [],
  rules: [{ glob: "coord/**", scopes: ["read:coord"] }],
});

type Persona = { vaults: string[]; scopes: string[]; agent?: string };
/** Only the first three have a role on the boards. `both` lists the boards' vault second. */
const personasOf = (): Record<string, Persona> => {
  const writing = () => BOTH.split(" ");
  return {
    writer: { vaults: ["v1"], scopes: writing(), agent: "codex@cave" },
    reader: { vaults: ["v1"], scopes: ["read:notes"], agent: "reader@cave" },
    both: { vaults: ["v2", "v1"], scopes: writing(), agent: "both@cave" },
    outsider: { vaults: ["v2"], scopes: writing(), agent: "far@cave" },
    agentless: { vaults: ["v1"], scopes: writing() },
  };
};

/** A server that hosts the boards, over the stores of a flow. The personas can be changed in place. */
async function serving(o: { silent?: boolean; acl?: FolderAcl; scopesSupported?: string[] } = {}) {
  const base = await makeFlow({
    vaults: ["v1", "v2"],
    boards: [BOARD, OTHER],
    ...(o.scopesSupported ? { scopesSupported: o.scopesSupported } : {}),
    ...(o.silent ? { as: { consent: { remembered: "silent" } } } : {}),
  });
  const personas = personasOf();
  const stores = { registry: base.registry, oauthDb: base.db };
  const flow: Flow = { ...base, app: boardServer(base.auth, personas, hosted, stores, o.acl) };
  return { flow, personas };
}

const codes = (flow: Flow) => rows(flow, "SELECT 1 FROM auth_codes").length;

/** Ask for `resource`, sign in if the browser has not, and load the page that consent answers with. */
async function toConsent(flow: Flow, jar: Jar, resource: string, scope = BOTH) {
  const { verifier, challenge } = pkce();
  const next = (await authorize(flow, jar, challenge, { resource, scope })).headers.get("location");
  const handle = handleOf(next);
  if (next?.startsWith("/oauth/login")) await loginFor(flow, jar, next);
  const page = await consentPage(flow, jar, handle);
  const answer = (fields: Record<string, string> = {}) =>
    consentPost(flow, jar, { csrf: page.csrf, request: handle, decision: "approve", ...fields });
  return { page: page.seen, handle, verifier, answer };
}

const metadataOf = async (res: Response) =>
  (await res.json()) as { resource: string; scopes_supported: string[] };

const optionsOf = (html: string) =>
  [...html.matchAll(/<option value="([^"]*)"/g)].map(([, value]) => value);

describe("the metadata of a board", () => {
  it("is served for both addresses, each naming itself exactly", async () => {
    const { flow } = await serving();
    for (const [resource, path] of [
      [mcp, `/boards/${BOARD}/mcp`],
      [home, `/boards/${BOARD}`],
      [other.mcp, `/boards/${OTHER}/mcp`],
      [other.home, `/boards/${OTHER}`],
    ]) {
      // Asked for on another host: the document follows the config, not the request.
      const url = `http://localhost${new URL(WELL_KNOWN).pathname}${path}`;
      const res = await flow.app.request(url, { headers: { host: "evil.example" } });
      expect([path, res.status, await res.json()]).toEqual([
        path,
        200,
        {
          resource,
          authorization_servers: [ISSUER],
          bearer_methods_supported: ["header"],
          scopes_supported: ["read:notes", "write:notes"],
        },
      ]);
    }
  });

  it("does not exist for anything else", async () => {
    const { flow } = await serving();
    const unknown = "01J0000000000000000000000C";
    for (const path of [
      `/boards/${unknown}`,
      `/boards/${unknown}/mcp`,
      `/boards/${BOARD.toLowerCase()}/mcp`,
      `/boards/${BOARD}/a2a`,
      "/boards",
      "/boards/mcp",
    ]) {
      expect([path, (await flow.app.request(`${WELL_KNOWN}${path}`)).status]).toEqual([path, 404]);
    }
  });

  it("does not exist where no authorization server is named", async () => {
    const { flow } = await serving();
    const alone = { ...flow.auth, as: undefined, jwtSecret: "s".repeat(48) };
    const app = boardServer(alone, personasOf(), hosted);
    expect((await app.request(`${WELL_KNOWN}/boards/${BOARD}/mcp`)).status).toBe(404);
  });

  it("lists the scopes the folder's rules ask for", async () => {
    const { flow } = await serving({ acl: RULED });
    for (const path of [`/boards/${BOARD}`, `/boards/${BOARD}/mcp`]) {
      const doc = await metadataOf(await flow.app.request(`${WELL_KNOWN}${path}`));
      expect(doc.scopes_supported).toEqual(["read:notes", "write:notes", "read:coord"]);
    }
  });

  it.each([
    ["those of a board that it covers", ["read:*", "delete:notes"], ["read:notes", "read:coord"]],
    ["none when it covers none", ["delete:notes"], undefined],
    ["all when it is empty", [], ["read:notes", "write:notes", "read:coord"]],
    ["all when it names no scope", ["offline_access"], ["read:notes", "write:notes", "read:coord"]],
  ])("lists of auth.scopesSupported %s", async (_what, scopesSupported, listed) => {
    const { flow } = await serving({ acl: RULED, scopesSupported });
    const doc = await metadataOf(await flow.app.request(`${WELL_KNOWN}/boards/${BOARD}/mcp`));
    expect(doc.scopes_supported).toEqual(listed);
  });

  it.each([
    ["lists no scopes of its own", undefined],
    ["lists the operator's scopes", ["mcp:tools"]],
  ])("%s for an external authorization server, as /mcp does", async (_what, scopesSupported) => {
    const { flow } = await serving();
    const external = {
      ...flow.auth,
      as: undefined,
      jwtSecret: "s".repeat(48),
      authorizationServers: ["https://idp.test"],
      ...(scopesSupported ? { scopesSupported } : {}),
    };
    const app = boardServer(external, personasOf(), hosted);
    for (const path of ["/mcp", `/boards/${BOARD}`, `/boards/${BOARD}/mcp`]) {
      const doc = await metadataOf(await app.request(`${WELL_KNOWN}${path}`));
      expect([path, doc.scopes_supported]).toEqual([path, scopesSupported]);
    }
  });

  it("leaves the vault endpoint's documents as they are without boards", async () => {
    const { flow } = await serving({ acl: RULED });
    const stores = { registry: flow.registry, oauthDb: flow.db };
    const plain = appWith(flow.auth, undefined, stores);
    for (const path of ["", "/mcp", "/mcp/essentials"]) {
      const [withBoards, without] = await Promise.all(
        [flow.app, plain.app].map(async (app) => {
          const res = await app.request(`${WELL_KNOWN}${path}`);
          return [res.status, await res.json()];
        }),
      );
      expect(withBoards).toEqual(without);
    }
    await plain.close();
  });
});

describe("signing in to a board from its MCP address alone", () => {
  it.each([
    ["without folder rules", undefined, BOTH],
    ["under a folder rule that asks for a scope", RULED, `${BOTH} read:coord`],
  ])("ends in a tool call: %s", async (_what, acl, scope) => {
    const { flow, personas } = await serving(acl ? { acl } : {});
    // The persona needs the rule's scope as well as the token.
    if (acl) personas.writer?.scopes.push("read:coord");

    const refused = await flow.app.request(mcp, { method: "POST", body: "{}" });
    expect(refused.status).toBe(401);
    const document = await flow.app.request(resourceMetadataOf(refused) ?? "");
    expect((await metadataOf(document)).resource).toBe(mcp);

    const { provider, authUrl, access } = await signInAt(flow, mcp, { persona: "writer" });
    expect(authUrl.searchParams.get("resource")).toBe(mcp);
    expect(authUrl.searchParams.get("scope")).toBe(scope);
    expect(decodeJwt(access)).toMatchObject({ aud: mcp, persona: "writer", vault: "v1", scope });

    const client = new Client({ name: "t", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcp), {
        authProvider: provider,
        fetch: fetchFor(flow),
      }),
    );
    const result = await client.callTool({ name: "ready", arguments: { board: BOARD } });
    expect(result.isError ?? false).toBe(false);
    await client.close();
  });
});

describe("the consent page of a board", () => {
  it("offers the personas with a role there, and neither no persona nor a vault", async () => {
    const { flow } = await serving();
    for (const resource of [mcp, home]) {
      const { page } = await toConsent(flow, new Jar(), resource);
      expect(page.res.status).toBe(200);
      expect(page.text).toContain(`<code>${resource}</code>`);
      expect(optionsOf(page.text)).toEqual(["", "writer", "reader", "both"]);
      expect(page.text).toContain('name="persona" required');
      expect(page.text).not.toContain('name="vault"');
    }
  });

  it("leaves the vault's page with every persona and vault", async () => {
    const { flow, personas } = await serving();
    const { page, answer } = await toConsent(flow, new Jar(), RESOURCE);
    const vaults = ["", "v1", "v2"];
    expect(optionsOf(page.text)).toEqual(["", ...Object.keys(personas), ...vaults]);
    expect(page.text).not.toContain("required");
    expect(codeOf((await answer()).res.headers.get("location"))).not.toBe("");
  });

  it("binds the token to the board's vault, whichever the persona lists first", async () => {
    const { flow } = await serving();
    const { access } = await issue(flow, { resource: home, scope: BOTH }, { persona: "both" });
    expect(decodeJwt(access)).toMatchObject({ persona: "both", vault: "v1" });
    expect(await atBoard(flow.app.fetch, access)).toEqual({ mcp: 200, a2a: 200 });
  });

  it("refuses a form that names another persona, another vault or none", async () => {
    const { flow } = await serving();
    const { answer } = await toConsent(flow, new Jar(), mcp);
    for (const forged of [
      {},
      { vault: "v1" },
      { persona: "outsider" },
      { persona: "outsider", vault: "v2" },
      { persona: "agentless" },
      { persona: "ghost" },
      { persona: "both", vault: "v2" },
    ]) {
      const { res } = await answer(forged as Record<string, string>);
      expect([forged, res.status]).toEqual([forged, 400]);
    }
    expect(codes(flow)).toBe(0);
    // The request is still there for a choice that fits.
    const { res } = await answer({ persona: "writer" });
    expect(codeOf(res.headers.get("location"))).not.toBe("");
  });

  it("says so when no persona fits the permissions asked for", async () => {
    const { flow } = await serving();
    const { page } = await toConsent(flow, new Jar(), mcp, "delete:notes");
    expect(page.res.status).toBe(400);
    expect(page.text).toContain("No persona may use this board");
  });

  it("asks which personas fit with the scopes that are left in the end", async () => {
    const { flow, personas } = await serving({ acl: RULED });
    personas.writer?.scopes.push("read:coord");
    const { page, answer } = await toConsent(flow, new Jar(), mcp, `${BOTH} read:coord`);
    expect(optionsOf(page.text)).toEqual(["", "writer"]);
    const { res } = await answer({ persona: "writer", shown: "read:notes" });
    expect([res.status, codes(flow)]).toEqual([400, 0]);
  });
});

describe("a remembered consent", () => {
  const RESOURCES = {
    vault: RESOURCE,
    home,
    mcp,
    "other home": other.home,
    "other mcp": other.mcp,
  };
  /** What a new request for `resource` meets: a code at once, a Continue page, or the full page. */
  const meets = async (flow: Flow, jar: Jar, resource: string) => {
    const { page } = await toConsent(flow, jar, resource);
    if (codeOf(page.res.headers.get("location")) !== "") return "a code";
    if (page.text.includes('name="remembered"')) return "Continue";
    return page.text.includes('name="shown"') ? "the full page" : page.text;
  };

  it.each(Object.keys(RESOURCES) as (keyof typeof RESOURCES)[])(
    "for the %s covers that address and no other",
    async (approved) => {
      const { flow } = await serving({ silent: true });
      const jar = new Jar();
      const { answer } = await toConsent(flow, jar, RESOURCES[approved]);
      const done = await answer({ persona: "writer" });
      expect(codeOf(done.res.headers.get("location"))).not.toBe("");
      const seen: Record<string, string> = {};
      const expected: Record<string, string> = {};
      for (const [name, resource] of Object.entries(RESOURCES)) {
        seen[name] = await meets(flow, jar, resource);
        expected[name] = name === approved ? "a code" : "the full page";
      }
      expect(seen).toEqual(expected);
    },
  );

  it.each([[["read:notes"]], [[]]])(
    "holds for a client that asks for what the board's metadata lists of %j",
    async (scopesSupported) => {
      const { flow } = await serving({ silent: true, scopesSupported });
      const doc = await metadataOf(await flow.app.request(`${WELL_KNOWN}/boards/${BOARD}/mcp`));
      const jar = new Jar();
      const ask = () => toConsent(flow, jar, mcp, doc.scopes_supported.join(" "));
      await (await ask()).answer({ persona: "writer" });
      expect(codeOf((await ask()).page.res.headers.get("location"))).not.toBe("");
    },
  );

  /** What takes a persona its role on the board while the consent for it is remembered. */
  const LOSSES: [string, (p: Persona) => void][] = [
    ["its vault", (p) => p.vaults.splice(0, 1, "v2")],
    ["its scopes", (p) => p.scopes.splice(0)],
    ["its agent", (p) => delete p.agent],
  ];

  it.each(LOSSES)("gives no code once the persona lost %s", async (_what, lose) => {
    const { flow, personas } = await serving({ silent: true });
    const jar = new Jar();
    await (await toConsent(flow, jar, mcp)).answer({ persona: "writer" });
    expect(await meets(flow, jar, mcp)).toBe("a code");
    const before = codes(flow);
    if (personas.writer) lose(personas.writer);
    const { page } = await toConsent(flow, jar, mcp);
    expect(page.text).toContain('name="shown"');
    expect(optionsOf(page.text)).toEqual(["", "reader", "both"]);
    expect(codes(flow)).toBe(before);
  });

  it("gives no code on a Continue page loaded before the persona lost its role", async () => {
    const { flow, personas } = await serving();
    const jar = new Jar();
    await (await toConsent(flow, jar, mcp)).answer({ persona: "writer" });
    const { page, handle, answer } = await toConsent(flow, jar, mcp);
    expect(page.text).toContain('name="remembered"');
    const before = codes(flow);
    delete personas.writer;
    const { res } = await answer();
    expect(res.headers.get("location")).toBe(`/oauth/consent?request=${handle}`);
    expect(codes(flow)).toBe(before);
    expect((await get(flow, `/oauth/consent?request=${handle}`, jar)).text).toContain(
      'name="shown"',
    );
  });
});

describe("a persona that lost its role on the board", () => {
  it("gets no token for a code or a refresh token, and gets them again with the role", async () => {
    const { flow, personas } = await serving();
    const { refresh } = await issue(flow, { resource: mcp, scope: BOTH }, { persona: "writer" });
    const { verifier, challenge } = pkce();
    const over = { resource: mcp, scope: BOTH };
    const { code } = await obtainCode(flow, new Jar(), challenge, over, { persona: "writer" });
    const attempts = [tokenFields(code, verifier, { resource: mcp }), refreshFields(refresh)];

    const { writer } = personas;
    delete personas.writer;
    for (const fields of attempts) {
      const { res, body } = await exchange(flow, fields);
      expect([res.status, body.error]).toEqual([400, "invalid_grant"]);
    }
    if (writer) personas.writer = writer;
    for (const fields of attempts) expect((await exchange(flow, fields)).res.status).toBe(200);
  });

  it("keeps its tokens for the vault", async () => {
    const { flow, personas } = await serving();
    const { refresh } = await issue(flow, { scope: BOTH }, { persona: "writer" });
    delete personas.writer;
    expect((await exchange(flow, refreshFields(refresh))).res.status).toBe(200);
  });
});
