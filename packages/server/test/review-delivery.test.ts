import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { expect, it } from "vitest";
import { resolveElicitConfirmation, reviewDeliveryContext } from "../src/mcp/elicit-form";
import { startHttp } from "../src/transports/http";
import { makeTestVault } from "./m1-helpers";

type Surface = "flat" | "triad" | "domain";
type DeliveryResult = { structuredContent?: { details?: unknown }; resultType?: unknown };

const MODERN = "2026-07-28";

function recordDeliveryContext(vault: ReturnType<typeof makeTestVault>): unknown[] {
  const seen: unknown[] = [];
  const tool = vault.registry.list().find((def) => def.name === "write_note");
  if (!tool) throw new Error("test write tool unavailable");
  const handler = tool.handler;
  tool.handler = (input, ctx) => {
    seen.push(ctx.reviewDeliveryUnavailable);
    return handler(input, ctx);
  };
  return seen;
}

function writeRequest(surface: Surface, vaultId: string) {
  const input = { vault: vaultId, path: "agenda.md", content: "After", mode: "overwrite" };
  const name =
    surface === "triad" ? "call_capability" : surface === "domain" ? "notes" : "write_note";
  const args =
    surface === "triad"
      ? { name: "write_note", args: input }
      : surface === "domain"
        ? { action: "write_note", args: input }
        : input;
  return { name, args };
}

async function postWrite(
  port: number,
  surface: Surface,
  name: string,
  args: unknown,
  version: string | undefined,
  capabilities: object,
): Promise<DeliveryResult> {
  const endpoint = surface === "flat" ? "/mcp" : `/mcp/${surface}`;
  const response = await fetch(`http://127.0.0.1:${port}${endpoint}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-method": "tools/call",
      "mcp-name": name,
      ...(version ? { "mcp-protocol-version": version } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": capabilities,
          ...(version ? { "io.modelcontextprotocol/protocolVersion": version } : {}),
        },
      },
    }),
  });
  expect(response.status).toBe(200);
  const body = await response.text();
  const line = body.split("\n").find((part) => part.startsWith("data: "));
  return JSON.parse(line ? line.slice(6) : body).result;
}

function expectDeliveryDecision(result: DeliveryResult, unavailable: string | undefined): void {
  if (unavailable) {
    expect(result.structuredContent?.details).toMatchObject({
      approval_delivery: "not_offered",
      approval_unavailable: unavailable,
    });
  } else {
    expect(result.resultType).toBe("input_required");
  }
}

it.each(["flat", "triad", "domain"] as const)(
  "uses the native delivery decision for a %s write review marker",
  async (surface) => {
    let observations = 0;
    const vault = makeTestVault({
      files: { "agenda.md": "Before" },
      onWriteNoteConfirmationRequired: () => {
        observations++;
      },
    });
    const seen = recordDeliveryContext(vault);
    const config = ServerConfigSchema.parse({
      vaults: [{ id: vault.id, path: vault.root }],
      auth: { mode: "none" },
    });
    const http = await startHttp({
      name: "review-delivery-test",
      version: "test",
      registry: vault.registry,
      vaultRegistry: vault.vaultRegistry,
      db: vault.db,
      vaultId: vault.id,
      acl: vault.acl,
      auth: config.auth,
      host: "127.0.0.1",
      port: 0,
    });
    try {
      const { name, args } = writeRequest(surface, vault.id);
      for (const [version, capabilities, unavailable] of [
        [undefined, { elicitation: {} }, "delivery_unsupported"],
        [MODERN, { elicitation: { form: {} } }, undefined],
        [MODERN, { elicitation: { url: {} } }, "form_not_declared"],
        [MODERN, {}, "form_not_declared"],
        [MODERN, { elicitation: {} }, undefined],
      ] as const) {
        const result = await postWrite(http.port, surface, name, args, version, capabilities);
        expect(seen.at(-1)).toBe(unavailable);
        expectDeliveryDecision(result, unavailable);
        expect(vault.read("agenda.md")).toBe("Before");
      }
      expect(seen).toHaveLength(5);
      expect(observations).toBe(0);
    } finally {
      await http.close();
      vault.cleanup();
    }
  },
);

it("clears a prior delivery decision when a request is no longer fresh", () => {
  const v = makeTestVault();
  try {
    const caller = v.ctx({ transport: "http" });
    const first = resolveElicitConfirmation({});
    const marked = reviewDeliveryContext(
      caller,
      "write_note",
      "form_not_declared",
      first.freshForReview,
    );
    expect(marked.reviewDeliveryUnavailable).toBe("form_not_declared");
    const response = resolveElicitConfirmation({
      inputResponses: { confirm: { action: "cancel" } },
    });
    expect(response.freshForReview).toBe(false);
    expect(
      reviewDeliveryContext(marked, "write_note", "form_not_declared", response.freshForReview)
        .reviewDeliveryUnavailable,
    ).toBeUndefined();
    expect(
      reviewDeliveryContext(marked, "read_note", "form_not_declared", true)
        .reviewDeliveryUnavailable,
    ).toBeUndefined();
  } finally {
    v.cleanup();
  }
});
