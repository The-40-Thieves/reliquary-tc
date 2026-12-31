// Signing in the way an MCP client does, with the SDK client's own flow (401 -> resource_metadata ->
// PRM -> AS metadata -> PKCE -> token) against the in-process app of as-flow-harness.ts.
import {
  type OAuthClientProvider,
  UnauthorizedError,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect } from "vitest";
import { CLIENT_ID, CLIENT_REDIRECT, type Flow, obtainCode } from "./as-flow-harness";
import { Jar } from "./as-operator-harness";

/** The in-process app answers every URL the client builds; the host in the URL is the issuer's. */
export const fetchFor =
  (flow: Flow): typeof fetch =>
  (input, init) =>
    Promise.resolve(flow.app.request(input as string | URL | Request, init));

/** The metadata document a 401 names. */
export const resourceMetadataOf = (res: Response): string | undefined =>
  /resource_metadata="([^"]+)"/.exec(res.headers.get("www-authenticate") ?? "")?.[1];

/** An in-memory OAuth provider for the pre-registered test client; records the URL it is sent to. */
function providerFor() {
  let tokens: Awaited<ReturnType<NonNullable<OAuthClientProvider["tokens"]>>>;
  let verifier = "";
  const sent: URL[] = [];
  const provider: OAuthClientProvider = {
    redirectUrl: CLIENT_REDIRECT,
    clientMetadata: {
      client_name: "Test Client",
      redirect_uris: [CLIENT_REDIRECT],
      token_endpoint_auth_method: "none",
      scope: "read:notes",
    },
    state: () => "st-123",
    clientInformation: () => ({ client_id: CLIENT_ID }),
    tokens: () => tokens,
    saveTokens: (t) => {
      tokens = t;
    },
    redirectToAuthorization: (u) => {
      sent.push(u);
    },
    saveCodeVerifier: (v) => {
      verifier = v;
    },
    codeVerifier: () => verifier,
  };
  return { provider, sent, tokens: () => tokens };
}

/** Sign in at `url`, answering the consent page with `consent`; the access token the client then holds. */
export async function signInAt(flow: Flow, url: string, consent: Record<string, string> = {}) {
  const { provider, sent, tokens } = providerFor();
  const fetchFn = fetchFor(flow);
  const first = new StreamableHTTPClientTransport(new URL(url), {
    authProvider: provider,
    fetch: fetchFn,
  });
  await expect(new Client({ name: "t", version: "1" }).connect(first)).rejects.toBeInstanceOf(
    UnauthorizedError,
  );
  const authUrl = sent[0];
  if (authUrl === undefined) throw new Error("the client was never sent to the authorization URL");
  const over: Record<string, string> = {};
  for (const [k, v] of authUrl.searchParams) over[k] = v;
  const { code } = await obtainCode(
    flow,
    new Jar(),
    authUrl.searchParams.get("code_challenge") ?? "",
    over,
    consent,
  );
  await first.finishAuth(code);
  return {
    provider,
    authUrl,
    access: tokens()?.access_token ?? "",
    refresh: tokens()?.refresh_token,
  };
}
