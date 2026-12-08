// A client on the 2026-07-28 era calling a reviewed write_note: one JSON-RPC request per call,
// through the SDK's own HTTP handler, so the capabilities a request declares and the responses it
// carries are parsed exactly as they are for a real client.
import { randomBytes } from "node:crypto";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { getDefaultElicitTtlSeconds } from "../src/elicit";
import { createElicitCodec } from "../src/elicit-request-state";
import { createMcpServer } from "../src/mcp/server";
import { AFTER, cleanups, NOTE } from "./managed-review-live-fixture";
import { contextOf, SCOPES, type Who, type Wired } from "./managed-review-status-fixture";

const MODERN = "2026-07-28";
const META = "io.modelcontextprotocol";
/** The key the server puts its review link prompt under, and reads the answer from. */
export const LINK_KEY = "review_link";
export const BOTH = { elicitation: { form: {}, url: {} } };
export const LINK_ONLY = { elicitation: { url: {} } };
export const FORM_ONLY = { elicitation: { form: {} } };
/** The answer a client sends after its user approves the native confirmation form. */
export const APPROVED = { confirm: { action: "accept", content: { approve: true } } };

export type Codec = ReturnType<typeof createElicitCodec>;
type Sent = {
  inputResponses?: Record<string, unknown>;
  requestState?: string;
  /** Sent on the earlier era, which has no per-request input responses. */
  legacy?: boolean;
  /** Extra tool arguments, for a caller trying to steer the server through its input. */
  extra?: Record<string, unknown>;
  /** Sent through call_capability instead of by the tool's own name. */
  triad?: boolean;
};
type Wire = {
  resultType?: string;
  requestState?: string;
  inputRequests?: Record<string, { method?: string; params?: Record<string, unknown> }>;
  content?: { text?: string }[];
  structuredContent?: { code?: string; details?: Record<string, unknown> };
  isError?: boolean;
};

export const newCodec = (): Codec =>
  createElicitCodec(randomBytes(32).toString("hex"), getDefaultElicitTtlSeconds());

function body(capabilities: object, sent: Sent) {
  const version = sent.legacy ? {} : { [`${META}/protocolVersion`]: MODERN };
  const input = { vault: "v1", path: NOTE, mode: "overwrite", content: AFTER, ...sent.extra };
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: sent.triad ? "call_capability" : "write_note",
      arguments: sent.triad ? { name: "write_note", args: input } : input,
      _meta: {
        [`${META}/clientInfo`]: { name: "link-client", version: "1" },
        [`${META}/clientCapabilities`]: capabilities,
        ...version,
      },
      ...(sent.inputResponses ? { inputResponses: sent.inputResponses } : {}),
      ...(sent.requestState ? { requestState: sent.requestState } : {}),
    },
  };
}

async function post(handler: ReturnType<typeof createMcpHandler>, payload: object, sent: Sent) {
  const response = await handler.fetch(
    new Request("https://example.invalid/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-method": "tools/call",
        "mcp-name": sent.triad ? "call_capability" : "write_note",
        ...(sent.legacy ? {} : { "mcp-protocol-version": MODERN }),
      },
      body: JSON.stringify(payload),
    }),
  );
  const text = await response.text();
  const line = text.split("\n").find((part) => part.startsWith("data: "));
  return JSON.parse(line ? line.slice(6) : text) as { result?: Wire; error?: { code: number } };
}

/** What crossed the wire, and the parts of it the tests read. */
function received(answer: Awaited<ReturnType<typeof post>>) {
  const result = answer.result ?? {};
  const requests = result.inputRequests ?? {};
  return {
    result,
    rpcError: answer.error?.code,
    wire: JSON.stringify(answer),
    /** The same bytes with the sealed native state blanked: it is freshly sealed on every offer. */
    shape: JSON.stringify({ ...answer, result: { ...result, requestState: undefined } }),
    text: result.content?.[0]?.text ?? "",
    refused: result.isError === true,
    asks: Object.keys(requests),
    link: requests[LINK_KEY]?.params,
    state: result.requestState,
    details: result.structuredContent?.details,
  };
}

export type Reply = ReturnType<typeof received>;

/** A caller that declares `capabilities` on every request it sends. */
export function modernCaller(
  h: Wired,
  capabilities: object,
  who: Who = {},
  codec = newCodec(),
  extra: Partial<Parameters<typeof createMcpServer>[0]> = {},
) {
  const handler = createMcpHandler(
    (mcp) =>
      createMcpServer({
        name: "reliquary-tc",
        version: "test",
        registry: h.registry,
        context: () => contextOf(h, who),
        visibility: { grantedScopes: new Set(SCOPES) },
        elicitCodec: codec,
        facadeMode: "triad",
        era: mcp.era,
        ...extra,
      }),
    { legacy: "stateless" },
  );
  cleanups.push(() => handler.close());
  return async (sent: Sent = {}): Promise<Reply> =>
    received(await post(handler, body(capabilities, sent), sent));
}

/** What a sealed native state says, without the seal. */
export async function unsealed(codec: Codec, reply: Reply) {
  if (!reply.state) throw new Error("no native request state was offered");
  return codec.verify(reply.state);
}
