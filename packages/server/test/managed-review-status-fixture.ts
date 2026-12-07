// What a caller of a reviewed write_note receives: the tool result a real MCP server renders over
// the wired registry, for a client that cannot be shown a native confirmation form.
import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect } from "vitest";
import { addReviewerDesignation } from "../src/auth/as-reviewer-designations";
import { getDefaultElicitTtlSeconds } from "../src/elicit";
import { createElicitCodec } from "../src/elicit-request-state";
import type { CallerContext } from "../src/mcp/registry";
import { createMcpServer } from "../src/mcp/server";
import {
  AFTER,
  type Base,
  BEFORE,
  type Binding,
  baseParts,
  callerCtx,
  cleanups,
  type Harness,
  NOTE,
  ON,
  outstanding,
  RESOURCE,
  reviewConfig,
  type Switch,
  wired,
  wireTools,
} from "./managed-review-live-fixture";
import { preparedReviewFixture } from "./review-fixture";

export const REVIEW_PAGE = "https://example.invalid/oauth/review";
export const SCOPES = ["read:notes", "write:notes"];
export const HOW =
  `Nothing was changed.\nReview page: ${REVIEW_PAGE}\n` +
  "After the reviewer approves it there, send the identical call again, without an elicit_token. " +
  "A reply in chat is not approval. The token steps below still work as before.";
export const SENT = `This change was sent for review. ${HOW}`;
export const GONE =
  "The earlier review of this change is no longer valid. No new review was requested. Nothing was changed.";

export type Wired = Pick<Harness, "cache" | "acl" | "sub"> & Pick<Base, "registry">;
export type Who = {
  grantId?: string;
  transport?: CallerContext["transport"];
  at?: () => number;
};
type Surface = "flat" | "triad";

export function contextOf(h: Wired, who: Who): CallerContext {
  const base = callerCtx(h, "v1");
  const identity = {
    callerSub: h.sub,
    clientId: "writer",
    grantId: who.grantId ?? "writer",
    vault: "v1",
    resource: RESOURCE,
  };
  return {
    ...base,
    reviewDeliveryUnavailable: undefined,
    transport: who.transport ?? "http",
    reviewCaller: () => identity,
    ...(who.at ? { now: who.at } : {}),
  };
}

/** A connected client of a real MCP server. Returns the call that sends the same write each time. */
export async function caller(h: Wired, who: Who = {}, surface: Surface = "flat") {
  const server = createMcpServer({
    name: "reliquary-tc",
    version: "test",
    registry: h.registry,
    context: () => contextOf(h, who),
    visibility: { grantedScopes: new Set(SCOPES) },
    elicitCodec: createElicitCodec(randomBytes(32).toString("hex"), getDefaultElicitTtlSeconds()),
    facadeMode: surface,
  });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await server.connect(far);
  const client = new Client({ name: "plain-client", version: "1" }, { capabilities: {} });
  await client.connect(near);
  cleanups.push(() => client.close());
  return async (path = NOTE) => {
    const input = { vault: "v1", path, mode: "overwrite", content: AFTER };
    const request =
      surface === "flat"
        ? { name: "write_note", arguments: input }
        : { name: "call_capability", arguments: { name: "write_note", args: input } };
    return received(await client.callTool(request));
  };
}

/** The text block a client shows, and the whole result exactly as it crossed the wire. */
function received(result: unknown) {
  const { content, isError } = result as { content?: { text?: string }[]; isError?: boolean };
  return {
    text: content?.[0]?.text ?? "",
    wire: JSON.stringify(result),
    refused: isError === true,
  };
}

export const OFF = { ...ON, marker: undefined };
export type Reply = ReturnType<typeof received>;

/** The ordinary refusal with one paragraph added under its first line, and nothing else moved. */
export function withNotice(plain: Reply, notice: string): string {
  const [head, ...rest] = plain.text.split("\n");
  return [head, notice, ...rest].join("\n");
}

export const structured = (reply: Reply): string =>
  JSON.stringify(JSON.parse(reply.wire).structuredContent);

/** A live server and an ordinary one, answering the same caller. */
export async function pair(sw: Switch = ON, who: Who = {}) {
  const live = await wired(sw);
  const plain = await wired(OFF);
  const ordinary = await caller({ ...plain, sub: live.sub }, who);
  return { live, send: await caller(live, who), ordinary };
}

/** The outstanding review is declined by a real passkey ceremony on the wired store. */
export async function decline(h: Harness): Promise<string> {
  const store = h.wiring.managedReviews;
  const reviewId = outstanding(h)[0]?.reviewId;
  if (!store || !reviewId) throw new Error("no outstanding review to decline");
  expect(store.present(reviewId, h.session, Date.now())).toBeDefined();
  const options = await store.beginVerification(reviewId, h.session, "decline", h.rp, Date.now);
  if (!options) throw new Error("fixture ceremony unavailable");
  const assertion = h.authenticator.assert(options);
  expect(await store.finishDecline(reviewId, h.session, assertion, Date.now)).toBe(true);
  return reviewId;
}

/** A second requester identity with its own grant and reviewer designation. */
export function designate(h: Harness, grantId: string): void {
  h.history
    .prepare(
      `INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, vault, created_at)
       VALUES (?, ?, 'writer', 'https://writer.example/cb', ?, ?, 'v1', ?)`,
    )
    .run(grantId, h.sub, SCOPES.join(" "), RESOURCE, Date.now());
  const designation = addReviewerDesignation(h.history, {
    username: "operator",
    grantId,
    readGrantId: "reader",
    vaults: ["v1"],
    now: Date.now(),
  });
  if (!designation) throw new Error("fixture designation unavailable");
}

/** Every address in the text that points at the review page. */
export function reviewAddresses(text: string): string[] {
  return text.match(/https:\/\/example\.invalid\/oauth\/review[^\s]*/g) ?? [];
}

/** The production tool wiring around a stand-in review service that admits every request and
 * never has an approval to claim. `calls` counts what reached the stand-in's own members. */
export function standIn(over: Partial<Binding["store"]> = {}, before = BEFORE) {
  const base = baseParts(reviewConfig(ON));
  const root = base.vaultRegistry.resolve("v1").root;
  const effect = { vaultId: "v1", root, rel: NOTE, before, after: AFTER };
  const calls = { prepare: 0, admit: 0, claim: 0 };
  wireTools(base, "1")?.bind({
    available: () => true,
    prepare: () => {
      calls.prepare++;
      return preparedReviewFixture(effect, "operator");
    },
    store: {
      admit: () => ({ reviewId: `review-${++calls.admit}`, created: true }),
      status: () => ({ state: "pending", expiresAt: Date.now() + 60_000 }),
      claimExecution: () => {
        calls.claim++;
        return undefined;
      },
      finishExecution: () => "uncertain",
      ...over,
    },
  });
  return { ...base, sub: "writer-sub", calls };
}
