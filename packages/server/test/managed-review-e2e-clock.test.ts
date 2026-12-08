// Managed review through the composition root, at each deadline: the life of a review, the window
// an approval may be used in, and the pause after a decline. The wall clock is held and moved by
// hand, so every boundary is exact and nothing waits.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approvedReview,
  auditSince,
  BUDGET,
  base,
  clock,
  DECIDED,
  MINUTE,
  noticeOf,
  ON,
  requestReview,
  type Server,
  serving,
  stageForFile,
  TOLD,
} from "./managed-review-e2e-paths-fixture";

const { AFTER, BEFORE, boot, noteText } = base;
const REVIEW_LIFE = 15 * MINUTE;
const EXECUTION_WINDOW = 2 * MINUTE;
const DECLINE_PAUSE = 2 * MINUTE;

const stage = stageForFile();
beforeAll(() => {
  clock.hold();
});

const on = <T>(scenario: (server: Server) => Promise<T>) => serving(stage, ON, scenario);

it("executes an approval in the last millisecond of its window", () =>
  on(async (server) => {
    const { note, mark, resend } = await approvedReview(stage, server);
    clock.forward(EXECUTION_WINDOW - 1);
    expect((await resend()).refused).toBe(false);
    expect((await auditSince(stage, mark)).at(-1)).toBe("execution_completed");
    expect(noteText(stage.site, note)).toBe(AFTER);
  }));

it("lets an approval lapse when its window ends, and asks for a new review", () =>
  on(async (server) => {
    const { note, mark, resend } = await approvedReview(stage, server);
    clock.forward(EXECUTION_WINDOW);
    const late = await resend();
    expect(late.refused).toBe(true);
    expect(noticeOf(late.text)).toBe(TOLD.expired);
    expect(await auditSince(stage, mark)).toEqual([
      "requested",
      "approved",
      "expired",
      "requested",
    ]);
    expect(noteText(stage.site, note)).toBe(BEFORE);
  }));

it("opens no new review for a declined change until the pause after the decline ends", () =>
  on(async (server) => {
    const { note, mark, resend, reviewer } = await requestReview(stage, server);
    expect(await reviewer.decide(note, "decline")).toEqual(DECIDED.decline);
    clock.forward(DECLINE_PAUSE - 1);
    expect(noticeOf((await resend()).text)).toBe(TOLD.declined);
    expect(await auditSince(stage, mark)).toEqual(["requested", "declined"]);
    clock.forward(1);
    expect(noticeOf((await resend()).text)).toBe(TOLD.sent);
    expect(await auditSince(stage, mark)).toEqual(["requested", "declined", "requested"]);
    expect(noteText(stage.site, note)).toBe(BEFORE);
  }));

describe("at the deadline of two reviews, one never opened and one mid-decision", () => {
  type Review = Awaited<ReturnType<typeof requestReview>>;
  const seen = { early: "", lateFinish: {} as object, events: [] as string[], mark: 0 };
  let server: Server;
  let idle: Review;
  let opened: Review;

  beforeAll(async () => {
    server = await boot(stage.site, ON);
    idle = await requestReview(stage, server);
    opened = await requestReview(stage, server);
    const page = await opened.reviewer.open(opened.note);
    const signed = await opened.reviewer.sign(page, "approve");
    clock.forward(REVIEW_LIFE - 1);
    seen.early = await idle.reviewer.inbox();
    clock.forward(1);
    seen.lateFinish = await opened.reviewer.finish(page, "approve", signed);
    seen.events = await auditSince(stage, idle.mark);
  }, BUDGET);

  afterAll(async () => {
    await server?.close();
  });

  it("keeps both reviews open until the deadline and ends both as expired at it", async () => {
    expect(seen.early).toContain(`Review v1 / ${idle.note}<`);
    expect(seen.early).toContain(`Review v1 / ${opened.note}<`);
    expect(seen.events).toEqual(["requested", "requested", "expired", "expired"]);
    expect(await idle.reviewer.inbox()).toContain("No pending reviews available.");
    expect(noticeOf((await idle.resend()).text)).toBe(TOLD.expired);
  });

  it("refuses a passkey answer that arrives after the deadline, and writes nothing", async () => {
    expect(seen.lateFinish).toEqual(DECIDED.refused);
    expect(seen.events).not.toContain("approved");
    expect(noticeOf((await opened.resend()).text)).toBe(TOLD.expired);
    expect(noteText(stage.site, opened.note)).toBe(BEFORE);
  });
});
