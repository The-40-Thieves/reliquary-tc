// How the token and member checks of a hosted board are repeated for a caller that keeps a connection
// open. bun-smoke/boards-wait.test.ts has the wake streams and inbox calls that this ends.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoardAccess, BoardCaller } from "../src/boards/access";
import { MAX_FAILED_CHECKS, RECHECK_MS, standingMemberAt } from "../src/boards/standing";
import { BOARD } from "./boards-harness";

const CALLER: BoardCaller = { agent: "codex@cave", persona: "writer", expiresAt: 4_000_000_000 };

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** An accepted caller whose later checks answer what the test sets. */
const accepted = async () => {
  const answer = {
    checks: 0,
    member: true,
    caller: (): Promise<BoardCaller | undefined> => Promise.resolve(CALLER),
  };
  const access: BoardAccess = {
    caller() {
      answer.checks += 1;
      return answer.caller();
    },
    member: () => answer.member,
    mayWrite: () => true,
  };
  const got = await standingMemberAt(access, "t", BOARD, "home");
  if (got === undefined) throw new Error("refused");
  answer.checks = 0;
  return { answer, standing: got.standing, heard: vi.fn() };
};
const checks = (n: number) => vi.advanceTimersByTimeAsync(n * RECHECK_MS);

describe("the standing of a board's caller", () => {
  it("is checked again only while somebody listens", async () => {
    const { answer, standing, heard } = await accepted();
    expect(standing).toMatchObject({ expiresAt: CALLER.expiresAt });
    await checks(3);
    expect(answer.checks).toBe(0);
    const stops = [standing.onChange(heard), standing.onChange(() => {})];
    await checks(2);
    expect(answer.checks).toBe(2);
    stops[0]?.();
    await checks(1);
    expect(answer.checks).toBe(3);
    stops[1]?.();
    expect(vi.getTimerCount()).toBe(0);
    standing.onChange(heard)();
    expect(vi.getTimerCount()).toBe(0);
    expect(heard).not.toHaveBeenCalled();
    expect(standing.current()).toMatchObject(CALLER);
  });

  it.each([
    ["the token is refused", { caller: () => Promise.resolve(undefined) }],
    ["the caller is no member any more", { member: false }],
    [
      "the token names another agent",
      { caller: () => Promise.resolve({ ...CALLER, agent: "claude@cave" }) },
    ],
  ])("ends at the next check once %s", async (_name, change) => {
    const { answer, standing, heard } = await accepted();
    standing.onChange(heard);
    await checks(1);
    Object.assign(answer, change);
    expect(heard).not.toHaveBeenCalled();
    await checks(1);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(standing.current()).toBeUndefined();
  });

  it.each([
    ["fails", () => Promise.reject(new Error("no keys"))],
    ["hangs", () => new Promise<never>(() => {})],
  ])(
    "outlasts a check that %s for a while, and then is unknown, not refused",
    async (_n, broken) => {
      const { answer, standing, heard } = await accepted();
      const fine = answer.caller;
      standing.onChange(heard);
      answer.caller = broken;
      await checks(MAX_FAILED_CHECKS - 1);
      expect(heard).not.toHaveBeenCalled();
      expect(standing.current()).toMatchObject(CALLER);
      // The first check that hangs is noticed at the second, so that takes one more.
      await checks(2);
      expect(heard).toHaveBeenCalled();
      expect(() => standing.current()).toThrow(/no keys|does not answer/);
      // What is new asks for itself.
      answer.caller = fine;
      expect((await accepted()).standing.current()).toMatchObject(CALLER);
    },
  );

  it("counts only failures in a row", async () => {
    const { answer, standing, heard } = await accepted();
    const fine = answer.caller;
    standing.onChange(heard);
    for (let i = 0; i < 3; i++) {
      answer.caller = () => Promise.reject(new Error("no keys"));
      await checks(MAX_FAILED_CHECKS - 1);
      answer.caller = fine;
      await checks(1);
    }
    expect(heard).not.toHaveBeenCalled();
    expect(standing.current()).toMatchObject(CALLER);
  });
});
