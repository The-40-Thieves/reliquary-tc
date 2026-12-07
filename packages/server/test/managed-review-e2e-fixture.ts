// One managed deployment, restarted with different switches the way an operator would restart it:
// a config file on disk, the composition root (buildServerRuntime) reading it, the listener that
// boot binds, and every request sent to that listener over a real socket. The agent holds a bearer
// token the server's own authorization server issued; the reviewer is a browser session with a
// passkey, enrolled and used through the same routes a browser calls.
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { openOauthDb } from "../src/auth/oauth-db";
import { runAuthAsSetPassword } from "../src/cli/commands/auth-as";
import { runAuthAsReviewers } from "../src/cli/commands/auth-as-reviewers";
import { runAuthAsVaults } from "../src/cli/commands/auth-as-vaults";
import { resolveServeConfig } from "../src/cli/resolve-config";
import { buildServerRuntime } from "../src/runtime/server-runtime";
import * as serving from "../src/transports/serve";
import * as caseSensitivity from "../src/vault/case-sensitivity";
import {
  exchange,
  type Flow,
  get,
  Jar,
  obtainCode,
  PASSWORD,
  pkce,
  post,
  tokenFields,
} from "./as-flow-harness";
import { makeTempDir, rmTemp } from "./tmp";
import { VirtualAuthenticator } from "./webauthn-authenticator";

const ISSUER = "https://review.example.invalid";
const RESOURCE = `${ISSUER}/mcp`;
export const REVIEW_PAGE = `${ISSUER}/oauth/review`;
const MARKER = "RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT";
export const BEFORE = "# Meeting agenda\n";
export const AFTER = "# Revised agenda\n";
/** One note per scenario, so each review has its own note. */
export const NOTES = {
  plain: "agenda.md",
  link: "minutes.md",
  shared: "budget.md",
  kept: "roadmap.md",
};
export const NO_PROMPTS = {};
export const LINK_PROMPTS = { elicitation: { url: {} } };
export const SCOPES = "read:notes write:notes";

const HOST = new URL(ISSUER).host;
const MODERN = "2026-07-28";
const META = "io.modelcontextprotocol";
const CLIENTS = ["writer", "reader", "other"];
const NULL_BODY = new Set([101, 204, 205, 304]);

/** What an operator sets before a restart. All absent is an ordinary boot. */
export type Switches = { marker?: "1"; rootKey?: boolean; vaultKey?: boolean };
export type Site = { root: string; cacheDir: string; configPath: string; cleanup: () => void };
export type Server = Awaited<ReturnType<typeof boot>>;

/** A vault, a cache directory and a config file that outlive every restart in the file. */
export function makeSite(): Site {
  // Resolved first: a Windows runner hands out short 8.3 temp paths the server would canonicalize.
  const dirs = ["vault", "cache", "config"].map((name) =>
    realpathSync(makeTempDir(`review-e2e-${name}-`)),
  );
  const [root = "", cacheDir = "", configDir = ""] = dirs;
  for (const note of Object.values(NOTES)) writeFileSync(join(root, note), BEFORE);
  const cleanup = (): void => {
    for (const dir of dirs) rmTemp(dir);
  };
  const site = { root, cacheDir, configPath: join(configDir, "config.json"), cleanup };
  writeConfig(site, {});
  return site;
}

/**
 * Review is refused on a filesystem that folds case. The managed deployment is Linux, where the
 * real probe runs untouched; Windows and macOS runners fold case, so only there is the per-path
 * answer replaced with the one Linux gives.
 */
export function simulateManagedFilesystem(): void {
  if (process.platform === "linux") return;
  vi.spyOn(caseSensitivity, "pathCaseFolding").mockImplementation(() => false);
}

const client = (id: string) => ({
  clientId: id,
  name: id,
  redirectUris: [`https://${id}.example.invalid/cb`],
});

/** Everything the managed deployment template requires, plus the two keys under test. */
function configOf(site: Site, sw: Switches) {
  const key = (on: boolean | undefined) =>
    on === undefined ? {} : { managedReview: { enabled: on } };
  return {
    securityProfile: "hardened",
    cacheDir: site.cacheDir,
    ...key(sw.rootKey),
    vaults: [
      { id: "v1", path: site.root, caseSensitive: true, mode: "headless", ...key(sw.vaultKey) },
    ],
    auth: {
      mode: "jwt",
      requireJti: true,
      resource: RESOURCE,
      as: { enabled: true, issuer: ISSUER, clients: CLIENTS.map(client) },
    },
    transports: {
      stdio: false,
      http: { enabled: true, host: "127.0.0.1", port: 8787, allowedHosts: [HOST] },
    },
    // The hardened profile reads nothing without an explicit whitelist.
    acl: { readPaths: ["*.md"], writePaths: ["*.md"] },
    toolVisibility: { disabled: ["add_vault", "session_rerun"] },
  };
}

function writeConfig(site: Site, sw: Switches): void {
  writeFileSync(site.configPath, JSON.stringify(configOf(site, sw), null, 2));
}

/** Write the config, set or clear the deployment marker, and start the server from the file. */
export async function boot(site: Site, sw: Switches) {
  writeConfig(site, sw);
  // Always stubbed: an absent marker is removed, so one set in the environment is not inherited.
  vi.stubEnv(MARKER, sw.marker);
  const config = resolveServeConfig(site.configPath);
  // The one departure from the file: any free port, read back from the listener boot binds.
  config.transports.http.port = 0;
  const bind = vi.spyOn(serving, "serveHono");
  let runtime: Awaited<ReturnType<typeof buildServerRuntime>> | undefined;
  try {
    runtime = await buildServerRuntime(config, site.configPath);
    await runtime.start();
    const listener = await bind.mock.results.at(-1)?.value;
    if (!listener) throw new Error("the composition root bound no HTTP listener");
    const running = runtime;
    return {
      port: listener.port,
      close: async () => {
        await running.close("test restart");
        vi.unstubAllEnvs();
      },
    };
  } catch (e) {
    await runtime?.close("test boot failure");
    vi.unstubAllEnvs();
    throw e;
  } finally {
    bind.mockRestore();
  }
}

function toResponse(message: IncomingMessage, body: Buffer): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(message.headers)) {
    for (const one of Array.isArray(value) ? value : [value ?? ""]) headers.append(name, one);
  }
  const status = message.statusCode ?? 0;
  return new Response(NULL_BODY.has(status) ? null : body, { status, headers });
}

/** One request to the listening socket, addressed the way the TLS proxy in front would forward it. */
function socketRequest(port: number) {
  return (url: string | URL, init: RequestInit = {}): Promise<Response> =>
    new Promise((resolve, reject) => {
      const target = new URL(url);
      const headers = { ...Object.fromEntries(new Headers(init.headers)), host: HOST };
      const options = {
        host: "127.0.0.1",
        port,
        method: init.method ?? "GET",
        path: `${target.pathname}${target.search}`,
        headers,
      };
      const sent = httpRequest(options, (message) => {
        const chunks: Buffer[] = [];
        message.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        message.on("end", () => {
          resolve(toResponse(message, Buffer.concat(chunks)));
        });
        message.on("error", reject);
      });
      sent.on("error", reject);
      sent.end(init.body === undefined || init.body === null ? undefined : String(init.body));
    });
}

/** The browser helpers of the authorization-server suites, pointed at the socket. */
export function browserOf(server: Pick<Server, "port">): Flow {
  const routes = {
    app: { request: socketRequest(server.port) },
    issuer: ISSUER,
    url: (path: string) => `${ISSUER}${path}`,
  };
  return routes as unknown as Flow;
}

/** `reliquary-tc auth as set-password --stdin`, run in this process against the config file. */
export async function claimOperator(site: Site): Promise<void> {
  const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await runAuthAsSetPassword(
      { kind: "auth", sub: "as-set-password", configPath: site.configPath, stdin: true },
      { readStdin: async () => PASSWORD },
    );
  } finally {
    out.mockRestore();
  }
}

/**
 * `reliquary-tc auth as vaults set --user operator --vaults v1`, run in this process. A grant is bound
 * to a vault only through a persona or through the account's own vault bound, and a reviewer's read
 * grant may not carry a persona, so the designation below exists only for an account limited to one
 * vault. The account has no grants yet, so the command needs no confirmation.
 */
export async function boundOperatorToVault(site: Site): Promise<void> {
  const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await runAuthAsVaults({
      kind: "auth",
      sub: "as-vaults-set",
      configPath: site.configPath,
      user: "operator",
      vaults: ["v1"],
    });
  } finally {
    out.mockRestore();
  }
}

/** Authorization code with PKCE through login and consent, then the token endpoint. */
export async function tokenFor(browser: Flow, jar: Jar, clientId: string, scope: string) {
  const { verifier, challenge } = pkce();
  const bound = {
    client_id: clientId,
    redirect_uri: client(clientId).redirectUris[0],
    resource: RESOURCE,
  };
  const { code } = await obtainCode(browser, jar, challenge, { ...bound, scope });
  const { res, body } = await exchange(browser, tokenFields(code, verifier, bound));
  expect(res.status, JSON.stringify(body)).toBe(200);
  return String(body.access_token);
}

async function postJson(browser: Flow, jar: Jar, path: string, extra: object, body: unknown) {
  const res = await browser.app.request(browser.url(path), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ISSUER,
      cookie: jar.header(),
      ...extra,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  expect(res.status, `${path}: ${text}`).toBe(200);
  return JSON.parse(text) as unknown;
}

/** One attribute of the element with this id, found by plain search of the page. */
function attributeOf(html: string, id: string, attribute: string): string {
  const start = html.indexOf(`id="${id}"`);
  const tag = start < 0 ? "" : html.slice(start, html.indexOf(">", start));
  const marker = `${attribute}="`;
  const at = tag.indexOf(marker);
  if (at < 0) return "";
  const from = at + marker.length;
  return tag.slice(from, tag.indexOf('"', from));
}

/** The signed-in operator enrols a passkey on the account page, as a browser would. */
export async function enrolPasskey(browser: Flow, jar: Jar) {
  const authenticator = new VirtualAuthenticator(ISSUER, new URL(ISSUER).hostname);
  const page = await get(browser, "/oauth/account", jar);
  const csrf = attributeOf(page.text, "passkey", "data-csrf");
  const token = { "x-csrf-token": csrf };
  const options = await postJson(browser, jar, "/oauth/passkey/register/options", token, {});
  const response = authenticator.register(options as Parameters<typeof authenticator.register>[0]);
  await postJson(browser, jar, "/oauth/passkey/register/verify", token, { response });
  return authenticator;
}

async function oauthRows<T>(site: Site, sql: string): Promise<T[]> {
  const opened = await openOauthDb(resolveServeConfig(site.configPath));
  try {
    return opened.db.prepare(sql).all() as T[];
  } finally {
    opened.close();
  }
}

/** The audit history, oldest first, read from oauth.db on a second connection. */
export async function auditEvents(site: Site): Promise<string[]> {
  const rows = await oauthRows<{ event: string }>(
    site,
    "SELECT event FROM review_audit ORDER BY id",
  );
  return rows.map((row) => row.event);
}

/** `reliquary-tc auth as reviewers add`, naming the writer's grant and the reader's. */
export async function designateReviewer(site: Site): Promise<void> {
  const grants = await oauthRows<{ id: string; clientId: string }>(
    site,
    "SELECT id, client_id AS clientId FROM grants WHERE revoked_at IS NULL",
  );
  const idOf = (clientId: string) => grants.find((grant) => grant.clientId === clientId)?.id;
  const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await runAuthAsReviewers({
      kind: "auth",
      sub: "as-reviewers-add",
      configPath: site.configPath,
      user: "operator",
      grantId: idOf("writer"),
      readGrantId: idOf("reader"),
    });
  } finally {
    out.mockRestore();
  }
}

type Wire = {
  result?: {
    resultType?: string;
    isError?: boolean;
    content?: { text?: string }[];
    structuredContent?: { content_hash?: string; path?: string; created?: boolean };
    inputRequests?: { review_link?: { method?: string; params?: unknown } };
  };
};
export type Caller = { server: Pick<Server, "port">; token: string; capabilities: object };

function toolCall(name: string, args: object, capabilities: object) {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name,
      arguments: args,
      _meta: {
        [`${META}/clientInfo`]: { name: "e2e-client", version: "1" },
        [`${META}/clientCapabilities`]: capabilities,
        [`${META}/protocolVersion`]: MODERN,
      },
    },
  };
}

/** One `tools/call` on the 2026-07-28 protocol, with the bearer token on a real request. */
async function callTool(who: Caller, name: string, args: object) {
  const res = await socketRequest(who.server.port)(RESOURCE, {
    method: "POST",
    headers: {
      authorization: `Bearer ${who.token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MODERN,
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify(toolCall(name, args, who.capabilities)),
  });
  const raw = await res.text();
  const line = raw.split("\n").find((part) => part.startsWith("data: "));
  const { result = {} } = JSON.parse(line ? line.slice(6) : raw) as Wire;
  return {
    status: res.status,
    /** The response body exactly as it left the server. */
    raw,
    result,
    text: result.content?.[0]?.text ?? "",
    refused: result.isError === true,
    link: result.inputRequests?.review_link,
  };
}

/** The hardened profile refuses an overwrite that does not name the hash of the note it read. */
export async function readHash(who: Caller, path: string): Promise<string> {
  const read = await callTool(who, "read_note", { vault: "v1", path });
  const hash = read.result.structuredContent?.content_hash;
  if (!hash) throw new Error(`read_note returned no content hash: ${read.raw}`);
  return hash;
}

/** `write_note` replacing one existing note. The same arguments every time it is called. */
export function overwrite(who: Caller, path: string, prevHash: string) {
  const input = { vault: "v1", path, mode: "overwrite", content: AFTER, prev_hash: prevHash };
  return callTool(who, "write_note", input);
}

const APPROVE_OPTIONS = /data-approve-options="([A-Za-z0-9_-]{43})"/;
const APPROVE_FINISH = /data-approve-finish="([A-Za-z0-9_-]{43})"/;
const REVIEW_ID = /name="review" value="([a-f0-9-]{36})"/;
const FORM_TOKEN = /name="csrf" value="([A-Za-z0-9_-]{43})"/;

/** The reviewer opens the inbox, opens the comparison of one note and approves with the passkey. */
export async function approveInBrowser(
  browser: Flow,
  jar: Jar,
  authenticator: VirtualAuthenticator,
  path: string,
): Promise<void> {
  const inbox = await get(browser, "/oauth/review", jar);
  expect(inbox.res.status).toBe(200);
  const form = inbox.text.split("<form").find((part) => part.includes(`Review v1 / ${path}<`));
  const review = REVIEW_ID.exec(form ?? "")?.[1] ?? "";
  const csrf = FORM_TOKEN.exec(form ?? "")?.[1] ?? "";
  const page = await post(browser, "/oauth/review/present", { review, csrf }, jar);
  expect(page.res.status, page.text).toBe(200);
  expect(page.text).toContain("Revised agenda");
  const header = (pattern: RegExp) => ({
    "x-review-handle": review,
    "x-review-csrf": pattern.exec(page.text)?.[1] ?? "",
  });
  const start = "/oauth/review/approve/options";
  const options = await postJson(browser, jar, start, header(APPROVE_OPTIONS), {});
  const response = authenticator.assert(options as Parameters<typeof authenticator.assert>[0]);
  const finish = "/oauth/review/approve/finish";
  const done = await postJson(browser, jar, finish, header(APPROVE_FINISH), { response });
  expect(done).toEqual({ state: "approved" });
}

export const noteText = (site: Site, path: string): string =>
  readFileSync(join(site.root, path), "utf8");

export { Jar };
