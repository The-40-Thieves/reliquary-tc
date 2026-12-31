// A server with boards on a real socket, wired through `wireTransports` from its config as `serve`
// does, and a browser in front of it, for the board suites that need Bun.
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { claimOperator } from "../src/auth/as-operator-store";
import { openOauthDb } from "../src/auth/oauth-db";
import { openDatabase } from "../src/db/open";
import { provisionCacheDb } from "../src/db/provision";
import { ToolRegistry } from "../src/mcp/registry";
import { MetricsRecorder } from "../src/metrics/registry";
import { buildAcls } from "../src/runtime/acl-build";
import { type TransportsWiring, wireTransports } from "../src/runtime/transport-wiring";
import { JobQueue } from "../src/scheduler/job-queue";
import { buildMemoryDefenseLookup } from "../src/util/memory-defense";
import { VaultRegistry } from "../src/vault/registry";
import {
  get,
  type Jar,
  type OperatorFixture,
  PASSWORD,
  post,
  submit,
} from "../test/as-operator-harness";

/** The public origin of the servers. A proxy in front of them would pass on its host name. */
export const ORIGIN = "https://boards.test";
const HOST = new URL(ORIGIN).host;

const REDIRECT = "https://app.test/cb";
/** What names the client below in its requests. */
export const CLIENT = { client_id: "c1", redirect_uri: REDIRECT };
/** An authorization server at ORIGIN that knows one client. */
export const withAs = {
  enabled: true,
  issuer: ORIGIN,
  clients: [{ clientId: CLIENT.client_id, name: "C", redirectUris: [REDIRECT] }],
};

/** A port nothing listens on: the config takes no port 0. */
export const freePort = () =>
  new Promise<number>((done, fail) => {
    const probe = createServer().once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => done(port));
    });
  });

/** The `transports` section: HTTP only, on a free local port, behind the proxy of ORIGIN. */
export const httpOnly = async () => ({
  stdio: false,
  http: { enabled: true, host: "127.0.0.1", port: await freePort(), allowedHosts: [HOST] },
});

/** Claims the authorization server for "operator", or it answers no request. */
export async function claim(config: ServerConfig, passwordHash: string): Promise<void> {
  mkdirSync(config.cacheDir, { recursive: true });
  const { db, close } = await openOauthDb(config);
  try {
    claimOperator(db, { username: "operator", passwordHash, now: Date.now() });
  } finally {
    close();
  }
}

export interface Booted {
  /** The local origin it listens on. */
  at: string;
  wiring: TransportsWiring;
  metrics: MetricsRecorder;
}

/** Boot from `config`. `managedReviewDeployment` is what the deployment marker sets. */
export async function boot(config: ServerConfig, managedReviewDeployment = false): Promise<Booted> {
  const vaultRegistry = new VaultRegistry(config.vaults);
  const { acl, aclByVault } = buildAcls(config.acl, config.vaults);
  const db = await openDatabase(":memory:");
  provisionCacheDb(db);
  const metrics = new MetricsRecorder();
  const wiring = await wireTransports({
    config,
    managedReviewDeployment,
    memoryDefenseForM1: buildMemoryDefenseLookup(config.vaults),
    version: "0.0.0-test",
    registry: new ToolRegistry({
      rootResolver: (id) => vaultRegistry.resolve(id).root,
      aclResolver: (id) => aclByVault.get(id) ?? acl,
    }),
    vaultRegistry,
    db,
    firstVaultId: vaultRegistry.default,
    acl,
    jobQueue: new JobQueue(db),
    startTask: () => {},
    metrics,
  });
  return { at: `http://127.0.0.1:${config.transports.http.port}`, wiring, metrics };
}

/** The server by its public address, over the socket: requests carry the public host name. */
export function browserAt(at: string): OperatorFixture {
  const request = (url: string | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("host", HOST);
    return fetch(String(url).replace(ORIGIN, at), { ...init, headers, redirect: "manual" });
  };
  const browser = { app: { request }, issuer: ORIGIN, url: (path: string) => ORIGIN + path };
  return browser as unknown as OperatorFixture;
}

/** The client asks for `scopes` at `resource`, and the operator signs in to consent. */
export async function askConsent(
  browser: OperatorFixture,
  jar: Jar,
  resource: string,
  scopes: string[],
) {
  const verifier = "v".repeat(43);
  const query = new URLSearchParams({
    ...CLIENT,
    resource,
    response_type: "code",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    scope: scopes.join(" "),
  });
  const { res } = await get(browser, `/oauth/authorize?${query}`, jar);
  const to = new URL(res.headers.get("location") ?? "", ORIGIN);
  const request = to.searchParams.get("request") ?? "";
  const operator = { username: "operator", password: PASSWORD, request };
  await submit(browser, `/oauth/login?request=${request}`, operator, jar);
  const page = await get(browser, `/oauth/consent?request=${request}`, jar);
  return {
    page,
    /** Approve for one persona. */
    async approve(persona: string): Promise<Response> {
      const form = { csrf: page.csrf, request, shown: scopes.join(" "), persona };
      return (await post(browser, "/oauth/consent", { ...form, decision: "approve" }, jar)).res;
    },
    /** The tokens the client gets for the code an approval sent back. */
    async redeem(approved: Response): Promise<{ access_token: string; refresh_token: string }> {
      const back = new URL(approved.headers.get("location") ?? "", ORIGIN);
      const code = back.searchParams.get("code");
      if (code === null) throw new Error(`consent: ${approved.status} ${await approved.text()}`);
      const body = new URLSearchParams({
        ...CLIENT,
        resource,
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
      });
      const got = await browser.app.request(`${ORIGIN}/oauth/token`, { method: "POST", body });
      if (got.status !== 200) throw new Error(`token: ${got.status} ${await got.text()}`);
      return (await got.json()) as { access_token: string; refresh_token: string };
    },
  };
}
