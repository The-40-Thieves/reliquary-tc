// A review ends when the authority behind it ends, not at its deadline: the 15 second cleanup of
// the production wiring finds a change made in the shared oauth.db, and a caller's own resend
// finds it sooner.
import { afterEach, expect, it, vi } from "vitest";
import { deleteSession } from "../src/auth/as-operator-store";
import * as serving from "../src/transports/serve";
import { signOutSession } from "./as-operator-harness";
import {
  approve,
  BEFORE,
  cleanups,
  events,
  type Harness,
  ISSUER,
  noteText,
  ON,
  outstanding,
  tempDir,
  wired,
} from "./managed-review-live-fixture";
import { caller, GONE, pair, REVIEW_PAGE, withNotice } from "./managed-review-status-fixture";

const TICK = 15_000;
const DECIDED = ["requested", "approved"];

afterEach(() => vi.useRealTimers());

function revokeDesignation(h: Harness): void {
  h.history.prepare("UPDATE reviewer_designations SET revoked_at = ?").run(Date.now());
}

it("refuses the resend of an approved change whose designation was revoked, and says so", async () => {
  const { live, send, ordinary } = await pair();
  await send();
  await approve(live);
  revokeDesignation(live);
  const again = await send();
  expect(again.refused).toBe(true);
  expect(again.text).toBe(withNotice(await ordinary(), GONE));
  expect(again.text).not.toContain(REVIEW_PAGE);
  expect(noteText(live)).toBe(BEFORE);
  expect(events(live)).toEqual([...DECIDED, "invalidated"]);
  expect((await send()).text).toBe(again.text);
  expect(events(live)).toEqual([...DECIDED, "invalidated"]);
});

/** A wired server whose cleanup timer the test drives; the clock itself stays real. */
async function ticking() {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const live = await wired(ON);
  return { live, send: await caller(live) };
}

it.each<[string, (h: Harness) => void]>([
  ["its designation is revoked in the shared database", revokeDesignation],
  [
    "the requesting grant is revoked",
    (h) => {
      h.history.prepare("UPDATE grants SET revoked_at = ? WHERE id = 'writer'").run(Date.now());
    },
  ],
  [
    "the reviewer's account is disabled",
    (h) => {
      h.history.prepare("UPDATE users SET disabled_at = ?").run(Date.now());
    },
  ],
  [
    "a second vault joins the running server",
    (h) => {
      h.vaultRegistry.register({ id: "late", path: tempDir("live-invalidation-late-") });
    },
  ],
  ["the session that approved it is gone", (h) => deleteSession(h.history, h.sessionId)],
])("ends an approved review at the next cleanup once %s, with no request", async (_name, end) => {
  const { live, send } = await ticking();
  await send();
  await approve(live);
  vi.advanceTimersByTime(TICK);
  expect(events(live)).toEqual(DECIDED);
  end(live);
  vi.advanceTimersByTime(TICK - 1);
  expect(events(live)).toEqual(DECIDED);
  vi.advanceTimersByTime(1);
  expect(events(live)).toEqual([...DECIDED, "invalidated"]);
  expect(noteText(live)).toBe(BEFORE);
});

it("only releases an undecided review when the session that opened it is gone", async () => {
  const { live, send } = await ticking();
  await send();
  const reviewId = outstanding(live)[0]?.reviewId ?? "";
  expect(live.wiring.managedReviews?.present(reviewId, live.session, Date.now())).toBeDefined();
  deleteSession(live.history, live.sessionId);
  vi.advanceTimersByTime(TICK);
  expect(events(live)).toEqual(["requested"]);
  expect((await send()).text).toContain(REVIEW_PAGE);
  expect(events(live)).toEqual(["requested"]);
});

it("voids a recorded approval the moment its reviewer signs out of the wired server", async () => {
  const listener = { port: 1, close: async () => {} };
  const serve = vi.spyOn(serving, "serveHono").mockResolvedValue(listener);
  cleanups.push(() => serve.mockRestore());
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const live = await wired({ ...ON, http: true });
  const app = serve.mock.calls[0]?.[0];
  if (!app) throw new Error("the HTTP transport was not served");
  await (await caller(live))();
  await approve(live);
  expect(events(live)).toEqual(DECIDED);
  expect(await signOutSession(app, ISSUER, live.sessionId)).toBe(303);
  expect(events(live)).toEqual([...DECIDED, "invalidated"]);
  expect(noteText(live)).toBe(BEFORE);
});
