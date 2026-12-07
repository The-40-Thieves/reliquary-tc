// A caller that resends the identical write_note after its review has run is told how that review
// ended. While that outcome is still held, an applied or unverified write asks for no new review.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ReliquaryTcError } from "@the-40-thieves/reliquary-tc-shared";
import { expect, it } from "vitest";
import { renderReviewNotice, reviewLinkOf, withReviewNotice } from "../src/mcp/review-notice";
import {
  AFTER,
  approve,
  events,
  NOTE,
  noteText,
  ON,
  outstanding,
  owned,
  wired,
} from "./managed-review-live-fixture";
import {
  caller,
  designate,
  HOW,
  OFF,
  pair,
  REVIEW_PAGE,
  SENT,
  standIn,
  withNotice,
} from "./managed-review-status-fixture";

const RETAINED = 120_000;
const RAN = ["requested", "approved", "execution_started", "execution_completed"];
const APPLIED = "This change was already applied after review. No new review was requested.";
const UNCERTAIN =
  "The reviewed write of this change did not record its result, so the note may or may not have " +
  "changed. No new review was requested. Read the note before sending this change again.";
const FAILED = "The reviewed write of this change failed before anything was written.";
const FAILED_AGAIN = `${FAILED} A new review was requested. ${HOW}`;
const FAILED_ONLY = `${FAILED} No new review was requested. Nothing was changed.`;

/** A caller whose reviewed write has just been applied. */
async function completed() {
  const clock = { skew: 0 };
  const made = await pair(ON, { at: () => Date.now() + clock.skew });
  await made.send();
  await approve(made.live);
  expect((await made.send()).refused).toBe(false);
  expect(events(made.live)).toEqual(RAN);
  return { ...made, clock };
}

it("tells a caller that resends an applied change so, and requests no new review", async () => {
  const { live, send, ordinary } = await completed();
  const again = await send();
  expect(again.refused).toBe(true);
  expect(JSON.parse(again.wire).structuredContent.code).toBe("elicit_required");
  expect(again.text).toBe(withNotice(await ordinary(), APPLIED));
  expect(again.text).not.toContain(REVIEW_PAGE);
  expect((await send()).wire).toBe(again.wire);
  expect(events(live)).toEqual(RAN);
  expect(outstanding(live)).toEqual([]);
  expect(noteText(live)).toBe(AFTER);
});

it("still says the change was applied when the call can no longer be prepared", async () => {
  const { live, send, ordinary } = await completed();
  live.history.prepare("UPDATE reviewer_designations SET revoked_at = ?").run(Date.now());
  expect((await send()).text).toBe(withNotice(await ordinary(), APPLIED));
  expect(events(live)).toEqual(RAN);
});

it("requests a review again once the applied outcome is no longer held", async () => {
  const { live, send, ordinary, clock } = await completed();
  clock.skew += RETAINED - 10_000;
  expect((await send()).text).toContain(APPLIED);
  clock.skew += 10_000;
  expect((await send()).text).toBe(withNotice(await ordinary(), SENT));
  expect(events(live)).toEqual([...RAN, "requested"]);
});

it("requests a review as before when the note no longer holds the applied change", async () => {
  const { live, send, ordinary } = await completed();
  writeFileSync(join(owned.dir, NOTE), "# Changed elsewhere\n");
  expect((await send()).text).toBe(withNotice(await ordinary(), SENT));
  expect(events(live)).toEqual([...RAN, "requested"]);
});

it("tells another caller sending the same content nothing about the applied change", async () => {
  const { live } = await completed();
  designate(live, "writer-b");
  const theirs = await (await caller(live, { grantId: "writer-b" }))();
  expect(theirs.text).toContain(SENT);
  expect(theirs.text).not.toContain(APPLIED);
});

type Ended = "completed" | "failed" | "uncertain";

/** A stand-in service whose first review has ended as `state`; the caller has sent the call once. */
async function ended(state: Ended, before?: string, over: Parameters<typeof standIn>[0] = {}) {
  const first: { state: Ended | "pending" } = { state: "pending" };
  const live = standIn(
    {
      status: (reviewId) =>
        reviewId === "review-1" && first.state !== "pending"
          ? { state: first.state, recordedAt: Date.now() }
          : { state: "pending", expiresAt: Date.now() + 60_000 },
      ...over,
    },
    before,
  );
  const plain = await wired(OFF);
  const send = await caller(live);
  expect((await send()).text).toContain(SENT);
  first.state = state;
  return { live, send, ordinary: await (await caller({ ...plain, sub: live.sub }))() };
}

it.each<[string, Ended, string | undefined, string, number]>([
  ["an applied write the note still holds", "completed", AFTER, APPLIED, 1],
  ["an applied write the note no longer holds", "completed", undefined, SENT, 2],
  ["a write whose result was not recorded", "uncertain", undefined, UNCERTAIN, 1],
  ["a write the note may already hold", "uncertain", AFTER, UNCERTAIN, 1],
  ["a write that failed before any effect", "failed", undefined, FAILED_AGAIN, 2],
  ["a failed write of what the note already holds", "failed", AFTER, FAILED_AGAIN, 2],
])("answers a resend after %s", async (_name, state, before, notice, admissions) => {
  const { live, send, ordinary } = await ended(state, before);
  const again = await send();
  expect(again.refused).toBe(true);
  expect(again.text).toBe(withNotice(ordinary, notice));
  expect(live.calls.admit).toBe(admissions);
});

it("says a failed write requested no new review when none could be admitted", async () => {
  const admitted = { calls: 0 };
  const { send, ordinary } = await ended("failed", undefined, {
    admit: () => (admitted.calls++ === 0 ? { reviewId: "review-1", created: true } : undefined),
  });
  expect((await send()).text).toBe(withNotice(ordinary, FAILED_ONLY));
});

it("answers as an ordinary server, and admits nothing, when the earlier outcome cannot be read", async () => {
  const asked = { calls: 0 };
  const live = standIn({
    status: () => {
      if (asked.calls++ > 0) throw new Error("review audit unavailable");
      return { state: "pending", expiresAt: Date.now() + 60_000 };
    },
  });
  const plain = await wired(OFF);
  const send = await caller(live);
  expect((await send()).text).toContain(SENT);
  const ordinary = await (await caller({ ...plain, sub: live.sub }))();
  expect((await send()).wire).toBe(ordinary.wire);
  expect(live.calls.admit).toBe(1);
});

const refusal = () => new ReliquaryTcError("elicit_required", "refused", { tool: "write_note" });

it.each<[string, string]>([
  ["completed", APPLIED],
  ["uncertain", UNCERTAIN],
])("names no page and no unchanged note for a %s review", (earlier, text) => {
  const carried = withReviewNotice(refusal(), { earlier }) as ReliquaryTcError;
  expect(renderReviewNotice(carried.details)).toBe(text);
  expect(text).not.toContain("Nothing was changed");
  expect(reviewLinkOf(carried.details)).toEqual({});
});

it.each<[string, object]>([
  ["an applied write beside a review page", { earlier: "completed", page: REVIEW_PAGE }],
  ["an unverified write beside a review page", { earlier: "uncertain", page: REVIEW_PAGE }],
  ["a state the caller is never told", { earlier: "executing" }],
  ["a state the caller is never told beside a page", { earlier: "cancelled", page: REVIEW_PAGE }],
])("carries no notice claiming %s", (_name, notice) => {
  const plain = refusal();
  expect(withReviewNotice(plain, notice)).toBe(plain);
});
