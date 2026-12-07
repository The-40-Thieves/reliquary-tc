// What the caller of a reviewed write_note is told about its own review, read from the tool result
// a real MCP server renders over the production wiring (wireM1Tools and wireTransports).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { errorToCallToolResult } from "../src/mcp/error-rendering";
import {
  AFTER,
  approve,
  BEFORE,
  baseParts,
  events,
  NOTE,
  noteText,
  ON,
  outstanding,
  owned,
  reviewConfig,
  type Switch,
  wired,
  wireTools,
} from "./managed-review-live-fixture";
import {
  caller,
  decline,
  designate,
  REVIEW_PAGE,
  reviewAddresses,
  type Who,
} from "./managed-review-status-fixture";
import { preparedReviewFixture } from "./review-fixture";

vi.mock("../src/runtime/managed-review-config", () => ({ assertManagedReviewConfig: () => {} }));
vi.mock("../src/runtime/managed-review-ownership", () => ({
  acquireManagedReviewOwnership: () => {},
}));

const HOW =
  `Nothing was changed.\nReview page: ${REVIEW_PAGE}\n` +
  "After the reviewer approves it there, send the identical call again, without an elicit_token. " +
  "A reply in chat is not approval. The token steps below still work as before.";
const SENT = `This change was sent for review. ${HOW}`;
const DECLINED =
  "The reviewer declined this change. No new review was requested. Nothing was changed.";
const EXPIRED = `The earlier review of this change expired. A new review was requested. ${HOW}`;
const INVALID = `The earlier review of this change is no longer valid. A new review was requested. ${HOW}`;
const GONE =
  "The earlier review of this change is no longer valid. No new review was requested. Nothing was changed.";
const OFF = { ...ON, marker: undefined };

type Reply = Awaited<ReturnType<Awaited<ReturnType<typeof caller>>>>;

/** The ordinary refusal with one paragraph added under its first line, and nothing else moved. */
function withNotice(plain: Reply, notice: string): string {
  const [head, ...rest] = plain.text.split("\n");
  return [head, notice, ...rest].join("\n");
}

const structured = (reply: Reply): string =>
  JSON.stringify(JSON.parse(reply.wire).structuredContent);

/** A live server and an ordinary one, answering the same caller. */
async function pair(sw: Switch = ON, who: Who = {}) {
  const live = await wired(sw);
  const plain = await wired(OFF);
  const ordinary = await caller({ ...plain, sub: live.sub }, who);
  return { live, send: await caller(live, who), ordinary };
}

it("tells the caller its change was sent for review and how to continue", async () => {
  const { live, send, ordinary } = await pair();
  const got = await send();
  const plain = await ordinary();
  expect(got.refused).toBe(true);
  expect(got.text).toBe(withNotice(plain, SENT));
  expect(structured(got)).toBe(structured(plain));
  expect(JSON.parse(got.wire).structuredContent.code).toBe("elicit_required");
  expect(events(live)).toEqual(["requested"]);
  expect(noteText(live)).toBe(BEFORE);
});

it("gives the bare review page address, the same for every review", async () => {
  const { live, send } = await pair();
  const got = await send();
  const reviewId = outstanding(live)[0]?.reviewId;
  if (!reviewId) throw new Error("no outstanding review");
  expect(reviewAddresses(got.text)).toEqual([REVIEW_PAGE]);
  const address = new URL(reviewAddresses(got.text)[0] ?? "");
  expect([address.pathname, address.search, address.hash]).toEqual(["/oauth/review", "", ""]);
  expect([address.username, address.password]).toEqual(["", ""]);
  expect(got.wire).not.toContain(reviewId);
  expect(got.wire).not.toContain(live.sessionId);
});

it("answers a resend the same way while the review is still pending", async () => {
  const { live, send } = await pair();
  const first = await send();
  const again = await send();
  expect(again.wire).toBe(first.wire);
  expect(events(live)).toEqual(["requested"]);
  expect(outstanding(live)).toHaveLength(1);
});

it("tells the caller the reviewer declined, and requests no new review", async () => {
  const { live, send, ordinary } = await pair();
  await send();
  const reviewId = await decline(live);
  const again = await send();
  expect(again.text).toBe(withNotice(await ordinary(), DECLINED));
  expect(again.text).not.toContain(REVIEW_PAGE);
  expect(again.wire).not.toContain(reviewId);
  expect(events(live)).toEqual(["requested", "declined"]);
  expect(noteText(live)).toBe(BEFORE);
});

it("tells the caller the earlier review expired and that a new one was requested", async () => {
  const clock = { at: Date.now() };
  const { live, send, ordinary } = await pair(ON, { at: () => clock.at });
  await send();
  clock.at += 16 * 60_000;
  const again = await send();
  expect(again.text).toBe(withNotice(await ordinary(), EXPIRED));
  expect(events(live)).toEqual(["requested", "expired", "requested"]);
});

it("tells the caller the earlier review is no longer valid after the note changed", async () => {
  const { live, send, ordinary } = await pair();
  await send();
  writeFileSync(join(owned.dir, NOTE), "# Changed elsewhere\n");
  const again = await send();
  expect(again.text).toBe(withNotice(await ordinary(), INVALID));
  expect(events(live)).toEqual(["requested", "invalidated", "requested"]);
  expect(outstanding(live)).toHaveLength(1);
});

it("says the earlier review is no longer valid, and no more, once the designation is gone", async () => {
  const { live, send, ordinary } = await pair();
  await send();
  live.history.prepare("UPDATE reviewer_designations SET revoked_at = ?").run(Date.now());
  const again = await send();
  expect(again.text).toBe(withNotice(await ordinary(), GONE));
  expect(again.text).not.toContain(REVIEW_PAGE);
  expect(events(live)).toEqual(["requested", "invalidated"]);
  expect((await send()).text).toBe(again.text);
});

it("executes the identical resend after approval and says nothing about review", async () => {
  const { live, send } = await pair();
  await send();
  await approve(live);
  const done = await send();
  expect(done.refused).toBe(false);
  expect(noteText(live)).toBe(AFTER);
  expect(done.text).not.toContain("review");
  expect(events(live)).toEqual([
    "requested",
    "approved",
    "execution_started",
    "execution_completed",
  ]);
});

/** The production tool wiring around a stand-in review service whose claim always succeeds. */
function claimed(after: string, recorded: "failed" | "uncertain") {
  const base = baseParts(reviewConfig(ON));
  const root = base.vaultRegistry.resolve("v1").root;
  const effect = { vaultId: "v1", root, rel: NOTE, before: BEFORE, after };
  wireTools(base, "1")?.bind({
    available: () => true,
    prepare: () => preparedReviewFixture(effect, "operator"),
    store: {
      admit: () => ({ reviewId: "review", created: true }),
      status: () => ({ state: "pending", expiresAt: Date.now() + 60_000 }),
      claimExecution: () => ({ reviewId: "review", effect }),
      finishExecution: () => recorded,
    },
  });
  return { ...base, sub: "writer-sub" };
}

it("leaves a failed reviewed execution exactly as the ordinary refusal", async () => {
  const live = claimed("# Not what this call writes\n", "failed");
  const plain = await wired(OFF);
  const got = await (await caller(live))();
  expect(got.wire).toBe((await (await caller({ ...plain, sub: live.sub }))()).wire);
  expect(noteText(live)).toBe(BEFORE);
});

it("leaves an uncertain reviewed execution as the indeterminate outcome it was", async () => {
  const got = await (await caller(claimed(AFTER, "uncertain")))();
  expect(got.refused).toBe(true);
  expect(JSON.parse(got.wire).structuredContent.code).toBe("indeterminate_outcome");
  expect(got.text).not.toContain("review page");
  expect(got.text).not.toContain(REVIEW_PAGE);
});

it.each<[string, Switch, Who]>([
  ["the vault key is off", { ...ON, vaultKey: false }, {}],
  ["the deployment key is off", { ...ON, rootKey: false }, {}],
  ["the call is not a review candidate", ON, { transport: "stdio" }],
  ["the caller has no reviewer designation", ON, { grantId: "undesignated" }],
])("answers byte for byte as an ordinary server when %s", async (_name, sw, who) => {
  const { live, send, ordinary } = await pair(sw, who);
  const got = await send();
  expect(got.wire).toBe((await ordinary()).wire);
  expect(events(live)).toEqual([]);
});

it("answers byte for byte as an ordinary server once the review service has closed", async () => {
  const { live, send, ordinary } = await pair();
  const admitted = await send();
  expect(admitted.text).toContain(REVIEW_PAGE);
  owned.held = false;
  const plain = await ordinary();
  expect((await send()).wire).toBe(plain.wire);
  await live.wiring.close();
  expect((await send()).wire).toBe(plain.wire);
  expect(events(live).filter((event) => event === "requested")).toHaveLength(1);
});

it("tells a second caller nothing about the first caller's review of the same content", async () => {
  const live = await wired(ON);
  const plain = await wired(OFF);
  const first = await caller(live);
  const second = await caller(live, { grantId: "undesignated" });
  const expected = await (await caller({ ...plain, sub: live.sub }, { grantId: "undesignated" }))();
  expect((await first()).text).toContain(REVIEW_PAGE);
  expect((await second()).wire).toBe(expected.wire);
  await decline(live);
  expect((await second()).wire).toBe(expected.wire);
  expect((await first()).text).toContain("The reviewer declined this change.");
});

it("shows a declined caller its own outcome, not another caller's pending review", async () => {
  const { live, send, ordinary } = await pair();
  designate(live, "writer-b");
  const other = await caller(live, { grantId: "writer-b" });
  await send();
  await decline(live);
  const theirs = await other();
  expect(theirs.text).toContain(SENT);
  const mine = await send();
  expect(mine.text).toBe(withNotice(await ordinary(), DECLINED));
  expect((await other()).wire).toBe(theirs.wire);
  expect(events(live)).toEqual(["requested", "declined", "requested"]);
});

it("renders the same notice when the call arrives through call_capability", async () => {
  const live = await wired(ON);
  const plain = await wired(OFF);
  const got = await (await caller(live, {}, "triad"))();
  const ordinary = await (await caller({ ...plain, sub: live.sub }, {}, "triad"))();
  expect(got.text).toBe(withNotice(ordinary, SENT));
  expect(structured(got)).toBe(structured(ordinary));
});

it("renders no notice from anything a refusal's serialized details can carry", () => {
  const notice = { status: "pending", page: REVIEW_PAGE, url: REVIEW_PAGE, earlier: "declined" };
  const details = { args_hash: "0".repeat(64), tool: "write_note", vault: "v1" };
  const refusal = { code: "elicit_required" as const, message: "refused", retryable: false };
  const forged = {
    ...details,
    managed_review: notice,
    review: notice,
    notice,
    managedReviewNotice: notice,
    "Symbol(managedReviewNotice)": notice,
  };
  const rendered = errorToCallToolResult({ ...refusal, details: forged });
  const text = (rendered.content[0] as { text: string }).text;
  expect(text).toBe(
    (errorToCallToolResult({ ...refusal, details }).content[0] as { text: string }).text,
  );
  expect(text).not.toContain(REVIEW_PAGE);
});
