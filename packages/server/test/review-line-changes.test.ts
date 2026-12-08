import { expect, it } from "vitest";
import { lineChanges, splitReviewLines } from "../src/auth/review-line-changes";

/** Rebuilds the proposed lines from the current ones and the reported changes. */
function apply(before: string, after: string): string | undefined {
  const result = lineChanges(before, after);
  if (!result.changes) return undefined;
  const out: string[] = [];
  let at = 0;
  for (const change of result.changes) {
    out.push(...result.before.slice(at, change.beforeStart));
    out.push(...result.after.slice(change.afterStart, change.afterEnd));
    at = change.beforeEnd;
  }
  return [...out, ...result.before.slice(at)].join("");
}

it("splits on every line ending without separating a carriage return from its line feed", () => {
  expect(splitReviewLines("")).toEqual([]);
  expect(splitReviewLines("a\r\nb\rc\n\nd")).toEqual(["a\r\n", "b\r", "c\n", "\n", "d"]);
  expect(splitReviewLines(" x\n")).toEqual([" x\n"]);
});

it("reports replaced, added and removed line ranges in order", () => {
  expect(lineChanges("a\nb\nc\nd\n", "a\nB\nc\nd\ne\n").changes).toEqual([
    { beforeStart: 1, beforeEnd: 2, afterStart: 1, afterEnd: 2 },
    { beforeStart: 4, beforeEnd: 4, afterStart: 4, afterEnd: 5 },
  ]);
  expect(lineChanges("a\nb\nc\n", "c\n").changes).toEqual([
    { beforeStart: 0, beforeEnd: 2, afterStart: 0, afterEnd: 0 },
  ]);
  expect(lineChanges("same\n", "same\n").changes).toEqual([]);
  expect(lineChanges("", "new").changes).toEqual([
    { beforeStart: 0, beforeEnd: 0, afterStart: 0, afterEnd: 1 },
  ]);
});

it("treats a changed line ending or final newline as a change", () => {
  expect(lineChanges("a\r\nb\n", "a\nb\n").changes).toEqual([
    { beforeStart: 0, beforeEnd: 1, afterStart: 0, afterEnd: 1 },
  ]);
  expect(lineChanges("a\nb", "a\nb\n").changes).toEqual([
    { beforeStart: 1, beforeEnd: 2, afterStart: 1, afterEnd: 2 },
  ]);
});

it("never reports an alignment that fails to rebuild the proposed text", () => {
  let seed = 7;
  const next = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let round = 0; round < 200; round++) {
    const make = () => Array.from({ length: next(30) }, () => `${"abc"[next(3)]}\n`).join("");
    const [before, after] = [make(), make()];
    expect(apply(before, after)).toBe(after);
  }
});

it("gives up on versions too different to align and trims shared lines first", () => {
  const side = (fill: string) => Array.from({ length: 16_000 }, (_, i) => `${fill}${i}\n`).join("");
  expect(lineChanges(side("a"), side("b")).changes).toBeUndefined();
  const shifted = `x\n${"\n".repeat(32 * 1024 - 2)}`;
  expect(apply("\n".repeat(32 * 1024), shifted)).toBe(shifted);
});
