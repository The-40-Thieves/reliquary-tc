// How much review work one caller's refused write_note calls may cause: past the budget a call
// gets the ordinary refusal and reaches neither review preparation nor the review store.
import { expect, it } from "vitest";
import { createReviewAttemptBudget } from "../src/runtime/managed-review-attempts";
import { AFTER, approve, BEFORE, events, noteText, ON, wired } from "./managed-review-live-fixture";
import { caller, OFF, pair, SENT, standIn, withNotice } from "./managed-review-status-fixture";

const T = 1_800_000_000_000;
const WINDOW = 60_000;
/** Preparations one caller may cause in a window; a refused call normally causes two. */
const BUDGET = 20;
const CALLERS = 256;

const at = (caller: string | null, now: number) => ({ caller, now: () => now });

function spendAll(spend: ReturnType<typeof createReviewAttemptBudget>, who: string, now: number) {
  for (let i = 0; i < BUDGET; i++) expect(spend(at(who, now)), `unit ${i + 1}`).toBe(true);
}

it("allows a caller a fixed number of preparations in a window, then none until one lapses", () => {
  const spend = createReviewAttemptBudget();
  spendAll(spend, "a", T);
  expect(spend(at("a", T))).toBe(false);
  expect(spend(at("a", T + WINDOW - 1))).toBe(false);
  expect(spend(at("a", T + WINDOW))).toBe(true);
});

it("does not count what it refused, so a steady resend still gets through each window", () => {
  const spend = createReviewAttemptBudget();
  spendAll(spend, "a", T);
  for (let i = 0; i < 100; i++) expect(spend(at("a", T + WINDOW - 1))).toBe(false);
  spendAll(spend, "a", T + WINDOW);
  expect(spend(at("a", T + WINDOW))).toBe(false);
});

it("keeps one caller's budget apart from another's", () => {
  const spend = createReviewAttemptBudget();
  spendAll(spend, "a", T);
  expect(spend(at("a", T))).toBe(false);
  spendAll(spend, "b", T);
});

it("refuses a call with no caller or no usable time", () => {
  const spend = createReviewAttemptBudget();
  expect(spend(at(null, T))).toBe(false);
  expect(spend(at("", T))).toBe(false);
  for (const now of [Number.NaN, -1, 1.5, Number.MAX_SAFE_INTEGER + 2])
    expect(spend(at("a", now)), String(now)).toBe(false);
  expect(spend({ caller: "a", now: () => T })).toBe(true);
});

it("does not refill when the clock steps back", () => {
  const spend = createReviewAttemptBudget();
  for (let i = 0; i < BUDGET / 2; i++) expect(spend(at("a", T))).toBe(true);
  for (let i = 0; i < BUDGET / 2; i++) expect(spend(at("a", T - 10 * WINDOW))).toBe(true);
  expect(spend(at("a", T - 10 * WINDOW))).toBe(false);
  expect(spend(at("a", T + 1))).toBe(false);
  expect(spend(at("a", T + WINDOW))).toBe(true);
});

it("remembers a bounded number of callers and refuses a new one while all are current", () => {
  const spend = createReviewAttemptBudget();
  for (let i = 0; i < CALLERS; i++) expect(spend(at(`caller-${i}`, T))).toBe(true);
  expect(spend(at("one-more", T))).toBe(false);
  expect(spend(at("caller-0", T))).toBe(true);
  expect(spend(at("one-more", T + WINDOW))).toBe(true);
});

it("answers as an ordinary server past the budget, and reaches no review work", async () => {
  const clock = { at: T };
  const live = standIn();
  const plain = await wired(OFF);
  const who = { at: () => clock.at };
  const send = await caller(live, who);
  const ordinary = await (await caller({ ...plain, sub: live.sub }, who))();
  for (let i = 0; i < BUDGET / 2; i++) expect((await send()).text).toBe(withNotice(ordinary, SENT));
  const spent = { ...live.calls };
  expect(spent).toEqual({ prepare: BUDGET, admit: BUDGET / 2, claim: BUDGET / 2 });
  expect((await send()).wire).toBe(ordinary.wire);
  expect((await send()).wire).toBe(ordinary.wire);
  expect(live.calls).toEqual(spent);
  expect((await (await caller({ ...live, sub: "another-sub" }, who))()).text).toContain(SENT);
  clock.at += WINDOW;
  expect((await send()).text).toBe(withNotice(ordinary, SENT));
});

it("holds an approved change back past the budget and runs it once the window allows", async () => {
  const clock = { skew: 0 };
  const { live, send, ordinary } = await pair(ON, { at: () => Date.now() + clock.skew });
  for (let i = 0; i < BUDGET / 2; i++) expect((await send()).text).toContain(SENT);
  await approve(live);
  const held = await send();
  expect(held.wire).toBe((await ordinary()).wire);
  expect(noteText(live)).toBe(BEFORE);
  expect(events(live)).toEqual(["requested", "approved"]);
  clock.skew += WINDOW;
  expect((await send()).refused).toBe(false);
  expect(noteText(live)).toBe(AFTER);
});
