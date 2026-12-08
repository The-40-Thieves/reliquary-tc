import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { REVIEW_DECISION_JS } from "../src/auth/review-decision-asset";
import { REVIEW_PAGE_JS, REVIEW_TIME_JS } from "../src/auth/review-time-asset";

const DEADLINE = "2027-01-15T08:00:00.000Z";

function fixture(remainingMs: string, datetime = DEADLINE) {
  const node = (attrs: Record<string, string> = {}) => ({
    textContent: "",
    disabled: true,
    getAttribute: (key: string) => attrs[key] ?? null,
    addEventListener: vi.fn(),
  });
  const nodes = {
    "review-deadline": node({ datetime }),
    "review-deadline-local": node(),
    "review-remaining": node({ "data-remaining-ms": remainingMs }),
    "review-time-alert": node(),
    "review-approve": node(),
    "review-decline": node(),
  };
  const clock = { now: 1_000_000, wall: 1_000_000 };
  const ticks: Array<() => void> = [];
  const fetch = vi.fn();
  const credentials = { get: vi.fn() };
  const clearInterval = vi.fn();
  runInNewContext(REVIEW_TIME_JS, {
    document: { getElementById: (key: string) => nodes[key as keyof typeof nodes] },
    Date: { now: () => clock.wall, parse: Date.parse },
    performance: { now: () => clock.now },
    Intl,
    setInterval: (tick: () => void) => ticks.push(tick),
    clearInterval,
    fetch,
    navigator: { credentials },
  });
  const advance = (ms: number, wallMs = ms) => {
    clock.now += ms;
    clock.wall += wallMs;
    for (const tick of ticks) tick();
  };
  return { nodes, advance, fetch, credentials, clearInterval, ticks };
}

it("counts down from the server's remaining time, whatever the device clock says", () => {
  const f = fixture("860000");
  expect(f.nodes["review-remaining"].textContent).toBe("14 minutes remain.");
  expect(f.nodes["review-deadline-local"].textContent).toContain("In your local time: ");
  expect(f.nodes["review-deadline-local"].textContent).toContain("2027");
  f.advance(20_000);
  expect(f.nodes["review-remaining"].textContent).toBe("14 minutes remain.");
  f.advance(1);
  expect(f.nodes["review-remaining"].textContent).toBe("13 minutes remain.");
  expect(f.nodes["review-time-alert"].textContent).toBe("");
});

it("does not gain time when the device clock is set back", () => {
  const f = fixture("860000");
  f.advance(60_000, -3_600_000);
  expect(f.nodes["review-remaining"].textContent).toBe("13 minutes remain.");
});

it("announces five minutes and one minute once each, then expiry, in words", () => {
  const f = fixture("301000");
  expect(f.nodes["review-time-alert"].textContent).toBe("");
  f.advance(1_000);
  expect(f.nodes["review-time-alert"].textContent).toBe("5 minutes remain to record a decision.");
  f.advance(180_000);
  expect(f.nodes["review-remaining"].textContent).toBe("2 minutes remain.");
  expect(f.nodes["review-time-alert"].textContent).toBe("5 minutes remain to record a decision.");
  f.advance(60_001);
  expect(f.nodes["review-remaining"].textContent).toBe("Less than 1 minute remains.");
  expect(f.nodes["review-time-alert"].textContent).toBe(
    "Less than 1 minute remains to record a decision.",
  );
  f.advance(60_000);
  expect(f.nodes["review-remaining"].textContent).toBe("This review has expired.");
  expect(f.clearInterval).toHaveBeenCalledTimes(1);
});

it("never enables a control, contacts the server or starts a passkey ceremony", () => {
  const f = fixture("120000");
  f.advance(200_000);
  expect(f.nodes["review-approve"].disabled).toBe(true);
  expect(f.nodes["review-decline"].disabled).toBe(true);
  expect(f.nodes["review-approve"].addEventListener).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.credentials.get).not.toHaveBeenCalled();
  for (const word of ["disabled", "fetch", "credentials", "review-approve", "review-decline"])
    expect(REVIEW_TIME_JS).not.toContain(word);
});

it("leaves the server's text alone when the page gives it nothing usable", () => {
  for (const f of [fixture("soon"), fixture("60000", "not a date"), fixture("-5")]) {
    expect(f.nodes["review-remaining"].textContent).toBe("");
    expect(f.nodes["review-deadline-local"].textContent).toBe("");
    expect(f.ticks).toEqual([]);
  }
});

it("is served ahead of the unchanged decision script", () => {
  expect(REVIEW_PAGE_JS).toBe(`${REVIEW_TIME_JS}${REVIEW_DECISION_JS}`);
  expect(REVIEW_TIME_JS).not.toContain("</script");
});
