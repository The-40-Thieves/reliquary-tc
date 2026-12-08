// Approval evidence at the server's own refusal point: which row a refused confirmation and a
// review link prompt leave behind, and that recording changes nothing a client receives.
import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { VaultId } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { provisionCacheDb } from "../src/db/provision";
import { getDefaultElicitTtlSeconds } from "../src/elicit";
import { createElicitCodec } from "../src/elicit-request-state";
import { type CallerContext, type ToolDefinition, ToolRegistry } from "../src/mcp/registry";
import { createMcpServer } from "../src/mcp/server";
import { requireConfirmation } from "../src/vault/hitl";
import { openMemoryDb } from "./helpers";
import { FORM_ONLY, LINK_ONLY, modernCaller } from "./managed-review-link-fixture";
import { ON, wired } from "./managed-review-live-fixture";

type Row = { event_type: string; error_code: string; tool_name: string; status: string };

const evidence = (db: ReturnType<typeof openMemoryDb>): Row[] =>
  db
    .prepare(
      `SELECT event_type, error_code, tool_name, status FROM event_log
       WHERE event_type IN ('hitl_refused', 'hitl_review_link', 'hitl_offered') ORDER BY id`,
    )
    .all();

const gated = {
  name: "evidence_gated",
  description: "test-only",
  inputSchema: z.object({ vault: VaultId }).strict(),
  vaultArg: "vault",
  requiredScopes: [],
  handler: (_input: unknown, ctx: CallerContext) => {
    requireConfirmation(ctx, "evidence_gated", { vault: "a" }, true, { path: "n.md" });
    return { ok: true };
  },
} as unknown as ToolDefinition;

/** A stdio-era client that declares no prompts, calling one gated tool once. */
async function refusedOnce(legacyElicitationShim: boolean) {
  const db = openMemoryDb();
  provisionCacheDb(db);
  const registry = new ToolRegistry({ rootResolver: () => undefined });
  registry.register(gated);
  const server = createMcpServer({
    name: "reliquary-tc",
    version: "0.0.0-test",
    registry,
    context: () => ({
      caller: "stdio",
      authenticated: true,
      grantedScopes: new Set(["*"]),
      vaultId: "a",
      db,
    }),
    visibility: { grantedScopes: new Set(["*"]) },
    elicitCodec: createElicitCodec(randomBytes(32).toString("hex"), getDefaultElicitTtlSeconds()),
    legacyElicitationShim,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "plain client", version: "1.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);
  try {
    const result = await client.callTool({ name: "evidence_gated", arguments: { vault: "a" } });
    const text = (result.content as { text?: string }[])[0]?.text ?? "";
    return { db, result, text };
  } finally {
    await client.close();
    await server.close();
  }
}

const REFUSAL_TEXT = [
  "Error [elicit_required]: This is an approval gate, not a failure. Ask the human to approve, then retry the same call with the minted token; do not use another route to make the change.",
  "Approval was not obtained, so nothing was changed. This is not a refusal. No confirmation prompt was offered for this request.",
  "Form elicitation support was not established for this request.",
  'This call needs the user\'s approval. Ask the user now whether to allow evidence_gated on "n.md". If they approve, an authorized server operator can run the command below. Retry the same call only with a valid elicit_token. Mint the token only after the user explicitly says yes.',
  "Chat approval alone does not satisfy this gate. If this client has no server shell access, ask the user to use a client with supported approval prompts or contact the server operator. Do not retry until approval is obtained.",
  "confirm with: reliquary-tc elicit --hash <hash> --tool evidence_gated --vault a --caller stdio",
  "(reads RELIQUARY_TC_CONFIG if set; otherwise add --config <path> or a vault/config path positional argument)",
].join("\n");

describe("a refused confirmation", () => {
  it("leaves one refused row naming the reason, the route, the prompts declared and the client", async () => {
    const { db, result } = await refusedOnce(true);
    expect(result.isError).toBe(true);
    expect(evidence(db)).toEqual([
      {
        event_type: "hitl_refused",
        error_code: "form_not_declared:direct:legacy:plain_client",
        tool_name: "evidence_gated",
        status: "skipped",
      },
    ]);
  });

  it("names a connection that cannot deliver a prompt at all", async () => {
    const { db } = await refusedOnce(false);
    expect(evidence(db).map((row) => row.error_code)).toEqual([
      "delivery_unsupported:direct:legacy:plain_client",
    ]);
  });

  it("sends the client the same refusal text as before", async () => {
    const { text } = await refusedOnce(true);
    expect(text.replace(/--hash [0-9a-f]{32} /, "--hash <hash> ")).toBe(REFUSAL_TEXT);
  });
});

describe("managed review and the modern era", () => {
  it("records a link prompt as a link prompt, and a later text refusal as a refusal", async () => {
    const live = await wired(ON);
    const send = modernCaller(live, LINK_ONLY);
    const first = await send();
    expect(first.asks).toEqual(["review_link"]);
    const second = await send({ inputResponses: { review_link: { action: "accept" } } });
    expect(second.refused).toBe(true);
    expect(evidence(live.cache).map((row) => [row.event_type, row.error_code])).toEqual([
      ["hitl_review_link", "url:direct:modern+url:link-client"],
      ["hitl_refused", "form_not_declared:direct:modern+url:link-client"],
    ]);
  });

  it("records a refusal reached through call_capability under the facade route", async () => {
    const live = await wired({ ...ON, marker: undefined });
    const got = await modernCaller(live, {})({ triad: true });
    expect(got.refused).toBe(true);
    expect(evidence(live.cache)).toEqual([
      {
        event_type: "hitl_refused",
        error_code: "form_not_declared:facade:modern:link-client",
        tool_name: "write_note",
        status: "skipped",
      },
    ]);
  });

  it("records no refusal when the native form is offered", async () => {
    const live = await wired({ ...ON, marker: undefined });
    const got = await modernCaller(live, FORM_ONLY)();
    expect(got.asks).toEqual(["confirm"]);
    expect(evidence(live.cache).map((row) => row.event_type)).toEqual(["hitl_offered"]);
  });
});
