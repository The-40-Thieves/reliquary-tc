// The review link prompt: which callers of a reviewed write_note are shown a link to the review
// page in place of the native confirmation form, and what their answer to it can and cannot do.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  APPROVED,
  BOTH,
  FORM_ONLY,
  LINK_KEY,
  LINK_ONLY,
  modernCaller,
  newCodec,
  type Reply,
  unsealed,
} from "./managed-review-link-fixture";
import {
  AFTER,
  approve,
  BEFORE,
  events,
  NOTE,
  noteText,
  ON,
  outstanding,
  owned,
  type Switch,
  wired,
} from "./managed-review-live-fixture";
import { decline, REVIEW_PAGE, type Who } from "./managed-review-status-fixture";

const PROMPT =
  "This change was sent for review. Nothing was changed. " +
  "Open the review page to approve or decline it. Answering this prompt is not approval.";
const SENT =
  `This change was sent for review. Nothing was changed.\nReview page: ${REVIEW_PAGE}\n` +
  "After the reviewer approves it there, send the identical call again, without an elicit_token. " +
  "A reply in chat is not approval. The token steps below still work as before.";
const OFF = { ...ON, marker: undefined };
const ACCEPT = { [LINK_KEY]: { action: "accept" } };
const without = (key: "vaultKey" | "rootKey"): Switch => ({ ...ON, [key]: false });

/** A live server and an ordinary one, answering the same caller with the same sealing key. */
async function pair(capabilities: object, sw: Switch = ON, who: Who = {}) {
  const live = await wired(sw);
  const plain = await wired(OFF);
  const codec = newCodec();
  const send = modernCaller(live, capabilities, who, codec);
  const ordinary = modernCaller({ ...plain, sub: live.sub }, capabilities, who, codec);
  return { live, codec, send, ordinary };
}

const restore = (): void => writeFileSync(join(owned.dir, NOTE), BEFORE);

function expectLinkPrompt(got: Reply): void {
  expect(got.result.resultType).toBe("input_required");
  expect(got.asks).toEqual([LINK_KEY]);
  expect(got.result.inputRequests?.[LINK_KEY]?.method).toBe("elicitation/create");
  expect(got.link).toEqual({ mode: "url", url: REVIEW_PAGE, message: PROMPT });
  expect(Object.keys(got.result).sort()).toEqual(["_meta", "inputRequests", "resultType"]);
  expect(got.state).toBeUndefined();
  expect(got.refused).toBe(false);
}

/** The slice 5a refusal: an error result whose text leads with the notice, and no prompt. */
function expectTextRefusal(got: Reply): void {
  expect(got.refused).toBe(true);
  expect(got.result.resultType).not.toBe("input_required");
  expect(got.asks).toEqual([]);
  expect(got.state).toBeUndefined();
  expect(got.text.split("\n").slice(1, 4).join("\n")).toBe(SENT);
  expect(got.details).toMatchObject({ reason: "approval_not_obtained" });
}

function expectNativeForm(got: Reply): void {
  expect(got.result.resultType).toBe("input_required");
  expect(got.asks).toEqual(["confirm"]);
  expect(got.result.inputRequests?.confirm?.params).toMatchObject({ mode: "form" });
  expect(got.state).toEqual(expect.any(String));
  expect(got.wire).not.toContain(REVIEW_PAGE);
}

it.each([
  ["form and link prompts", BOTH],
  ["link prompts only", LINK_ONLY],
])("answers an admitted caller that declares %s with one link prompt", async (_name, caps) => {
  const { live, send } = await pair(caps);
  const got = await send();
  expectLinkPrompt(got);
  const reviewId = outstanding(live)[0]?.reviewId;
  if (!reviewId) throw new Error("no outstanding review");
  expect(got.wire).not.toContain(reviewId);
  expect(got.wire).not.toContain(live.sessionId);
  expect(got.wire).not.toContain("confirm");
  expect(events(live)).toEqual(["requested"]);
  expect(noteText(live)).toBe(BEFORE);
});

it("keeps the native form for a client that declares form prompts only", async () => {
  const { live, codec, send, ordinary } = await pair(FORM_ONLY);
  const got = await send();
  const plain = await ordinary();
  expectNativeForm(got);
  expect(got.shape).toBe(plain.shape);
  expect(await unsealed(codec, got)).toEqual(await unsealed(codec, plain));
  expect(events(live)).toEqual([]);
  expect(outstanding(live)).toHaveLength(0);
});

it.each<[string, Switch, Who]>([
  ["the deployment marker is absent", OFF, {}],
  ["the vault key is off", without("vaultKey"), {}],
  ["the call arrives over stdio", ON, { transport: "stdio" }],
  ["the deployment key is off", without("rootKey"), {}],
  ["the caller has no reviewer designation", ON, { grantId: "undesignated" }],
])("runs the native form round trip unchanged when %s", async (_name, sw, who) => {
  const { live, codec, send, ordinary } = await pair(BOTH, sw, who);
  const offered = await send();
  const plain = await ordinary();
  expectNativeForm(offered);
  expect(offered.shape).toBe(plain.shape);
  expect(await unsealed(codec, offered)).toEqual(await unsealed(codec, plain));
  const done = await send({ requestState: offered.state, inputResponses: APPROVED });
  expect(done.refused).toBe(false);
  expect(noteText(live)).toBe(AFTER);
  restore();
  const again = await ordinary();
  expect(done.wire).toBe(
    (await ordinary({ requestState: again.state, inputResponses: APPROVED })).wire,
  );
  expect(events(live)).toEqual([]);
});

it("answers a request on the earlier era with text, whatever prompts it declares", async () => {
  const { live, send } = await pair(BOTH);
  const got = await send({ legacy: true });
  expectTextRefusal(got);
  expect(got.details).toMatchObject({ approval_unavailable: "delivery_unsupported" });
  expect(events(live)).toEqual(["requested"]);
});

it("does not read prompt support from the tool input", async () => {
  const { live, send, ordinary } = await pair(FORM_ONLY);
  const steer = {
    reviewLinkPrompt: true,
    _meta: { "io.modelcontextprotocol/clientCapabilities": BOTH },
    elicitation: { url: {} },
  };
  const got = await send({ extra: steer });
  expect(got.asks).not.toContain(LINK_KEY);
  expect(got.shape).toBe((await ordinary({ extra: steer })).shape);
  expect(events(live)).toEqual([]);
});

it("refuses in text, with no second prompt, when the link answer comes back before approval", async () => {
  const { live, send } = await pair(BOTH);
  expectLinkPrompt(await send());
  const got = await send({ inputResponses: ACCEPT });
  expectTextRefusal(got);
  expect(got.details).toMatchObject({ approval_delivery: "not_offered" });
  expect((await send({ inputResponses: ACCEPT })).wire).toBe(got.wire);
  expect(events(live)).toEqual(["requested"]);
  expect(outstanding(live)).toHaveLength(1);
  expect(noteText(live)).toBe(BEFORE);
});

it.each([
  ["form and link prompts", BOTH],
  ["link prompts only", LINK_ONLY],
])("writes on the retry after the reviewer approved, for %s", async (_name, caps) => {
  const { live, send } = await pair(caps);
  expectLinkPrompt(await send());
  await approve(live);
  const done = await send({ inputResponses: ACCEPT });
  expect(done.refused).toBe(false);
  expect(done.asks).toEqual([]);
  expect(noteText(live)).toBe(AFTER);
  expect(events(live)).toEqual([
    "requested",
    "approved",
    "execution_started",
    "execution_completed",
  ]);
});

it.each(["decline", "cancel"])(
  "leaves the review pending when the link prompt gets a %s",
  async (action) => {
    const { live, send } = await pair(BOTH);
    await send();
    const accepted = await send({ inputResponses: ACCEPT });
    const got = await send({ inputResponses: { [LINK_KEY]: { action } } });
    expectTextRefusal(got);
    expect(got.wire).toBe(accepted.wire);
    expect(got.text).not.toMatch(/declined this change|cancelled the confirmation prompt/);
    expect(got.text).not.toContain("did not complete");
    expect(outstanding(live)).toHaveLength(1);
    expect(events(live)).toEqual(["requested"]);
    await approve(live);
    expect((await send()).refused).toBe(false);
    expect(noteText(live)).toBe(AFTER);
  },
);

it("takes no answer under the link key as approval while the review is pending", async () => {
  const { live, send } = await pair(BOTH);
  await send();
  for (const answer of [
    { action: "accept", content: { approve: true } },
    { action: "accept", content: { approved: true, review: "approved" } },
    { approve: true },
  ]) {
    expectTextRefusal(await send({ inputResponses: { [LINK_KEY]: answer } }));
  }
  // The SDK drops an answer that is not an object, so the request is a first call again.
  expectLinkPrompt(await send({ inputResponses: { [LINK_KEY]: "accept" } }));
  expect(noteText(live)).toBe(BEFORE);
  expect(events(live)).toEqual(["requested"]);
});

it("lets a made-up link answer on a first call skip the prompt and nothing else", async () => {
  const { live, send } = await pair(BOTH);
  const got = await send({ inputResponses: ACCEPT });
  expectTextRefusal(got);
  expect(noteText(live)).toBe(BEFORE);
  expect(events(live)).toEqual(["requested"]);
  expectLinkPrompt(await send());
});

it("ignores a made-up link answer when review is off, and the native form still works", async () => {
  const { live, send, ordinary } = await pair(BOTH, OFF);
  const forged = { [LINK_KEY]: { action: "accept", content: { approve: true } } };
  const offered = await send({ inputResponses: forged });
  expectNativeForm(offered);
  expect(offered.shape).toBe((await ordinary()).shape);
  expect(noteText(live)).toBe(BEFORE);
  const stateOnly = await send({ requestState: offered.state, inputResponses: forged });
  expectNativeForm(stateOnly);
  expect(noteText(live)).toBe(BEFORE);
  const done = await send({ requestState: offered.state, inputResponses: APPROVED });
  expect(done.refused).toBe(false);
  expect(noteText(live)).toBe(AFTER);
});

it("accepts no native answer for a request it answered with a link prompt", async () => {
  const { live, send } = await pair(BOTH);
  expectLinkPrompt(await send());
  const bare = await send({ inputResponses: APPROVED });
  expectNativeForm(bare);
  expect(noteText(live)).toBe(BEFORE);
  const sealedElsewhere = await modernCaller(live, FORM_ONLY)();
  const foreign = await send({ requestState: sealedElsewhere.state, inputResponses: APPROVED });
  expect(foreign.rpcError).toEqual(expect.any(Number));
  const both = { ...APPROVED, ...ACCEPT };
  expect((await send({ requestState: "made-up", inputResponses: both })).rpcError).toBeDefined();
  expect(noteText(live)).toBe(BEFORE);
  expect(events(live)).toEqual(["requested"]);
});

/** A caller shown the link prompt, who then asks for the same write declaring form prompts only. */
async function linkThenForm() {
  const live = await wired(ON);
  const codec = newCodec();
  const send = modernCaller(live, BOTH, {}, codec);
  expectLinkPrompt(await send());
  const form = await modernCaller(live, FORM_ONLY, {}, codec)();
  expectNativeForm(form);
  return { live, send, form };
}

it("still confirms natively when the same caller asks for the form instead", async () => {
  const { live, send, form } = await linkThenForm();
  const done = await send({ requestState: form.state, inputResponses: APPROVED });
  expect(done.refused).toBe(false);
  expect(noteText(live)).toBe(AFTER);
  // The write went through the native form. The review it left behind is no longer valid.
  expect(events(live)).toEqual(["requested", "invalidated"]);
});

it("treats a link answer beside a native state or a native answer as a native round", async () => {
  const { live, send, form } = await linkThenForm();
  // Neither request is fresh for review, so each gets the native form and not the review refusal.
  expectNativeForm(await send({ requestState: form.state, inputResponses: ACCEPT }));
  expectNativeForm(await send({ inputResponses: { ...APPROVED, ...ACCEPT } }));
  expect(noteText(live)).toBe(BEFORE);
  expect(events(live)).toEqual(["requested"]);
});

it("sends the same prompt, and takes the same retry, through call_capability", async () => {
  const { live, send } = await pair(BOTH);
  expectLinkPrompt(await send({ triad: true }));
  expectTextRefusal(await send({ triad: true, inputResponses: ACCEPT }));
  await approve(live);
  expect((await send({ triad: true, inputResponses: ACCEPT })).refused).toBe(false);
  expect(noteText(live)).toBe(AFTER);
  expect(events(live).at(-1)).toBe("execution_completed");
});

it("answers in text, with no prompt and no form, once the reviewer declined", async () => {
  const { live, send } = await pair(BOTH);
  expectLinkPrompt(await send());
  await decline(live);
  const got = await send();
  expect(got.refused).toBe(true);
  expect(got.asks).toEqual([]);
  expect(got.state).toBeUndefined();
  expect(got.text).toContain(
    "The reviewer declined this change. No new review was requested. Nothing was changed.",
  );
  expect(got.wire).not.toContain(REVIEW_PAGE);
  expect(events(live)).toEqual(["requested", "declined"]);
  expect(noteText(live)).toBe(BEFORE);
});

it("shows a second caller no link prompt for the first caller's review", async () => {
  const { live, codec, send } = await pair(BOTH);
  const plain = await wired(OFF);
  const who = { grantId: "undesignated" };
  const second = modernCaller(live, BOTH, who, codec);
  const expected = await modernCaller({ ...plain, sub: live.sub }, BOTH, who, codec)();
  expectLinkPrompt(await send());
  const theirs = await second();
  expectNativeForm(theirs);
  expect(theirs.shape).toBe(expected.shape);
  expectNativeForm(await second({ inputResponses: ACCEPT }));
  await approve(live);
  expectNativeForm(await second({ inputResponses: ACCEPT }));
  expect(noteText(live)).toBe(BEFORE);
  expect(events(live)).toEqual(["requested", "approved"]);
});
