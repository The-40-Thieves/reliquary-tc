import { expect, it } from "vitest";
import { ReviewDecisionBudget } from "../src/transports/review-decision";

const NOW = 1_800_000_000_000;

it.each([
  { count: 8, operator: () => "operator", review: () => "review" },
  { count: 24, operator: () => "operator", review: (i: number) => `review-${i}` },
  { count: 100, operator: (i: number) => `operator-${i}`, review: (i: number) => `review-${i}` },
])("bounds rolling decision admission at $count requests", ({ count, operator, review }) => {
  const budget = new ReviewDecisionBudget();
  for (let i = 0; i < count; i++) {
    const release = budget.acquire(operator(i), review(i), NOW);
    expect(release).toBeDefined();
    release?.();
  }
  expect(budget.acquire(operator(count), review(count), NOW + 59_999)).toBeUndefined();
  expect(budget.acquire(operator(count), review(count), NOW + 60_000)).toBeDefined();
  expect(budget.acquire("later", "later", NOW + 59_999)).toBeUndefined();
});

it("retains in-flight limits even after rolling attempts expire", () => {
  const budget = new ReviewDecisionBudget();
  const releases = Array.from({ length: 8 }, (_, i) =>
    budget.acquire(`operator-${i}`, `review-${i}`, NOW),
  );
  expect(releases.every(Boolean)).toBe(true);
  expect(budget.acquire("additional", "additional", NOW + 60_000)).toBeUndefined();
  releases[0]?.();
  releases[0]?.();
  expect(budget.acquire("additional", "additional", NOW + 60_000)).toBeDefined();
  expect(budget.acquire("another", "another", NOW + 60_000)).toBeUndefined();
});

it("does not reopen a closed budget after active work settles", () => {
  const budget = new ReviewDecisionBudget();
  const release = budget.acquire("operator", "review", NOW);
  expect(release).toBeDefined();
  budget.close();
  release?.();
  budget.close();
  expect(budget.acquire("operator", "review", NOW + 60_000)).toBeUndefined();
});
