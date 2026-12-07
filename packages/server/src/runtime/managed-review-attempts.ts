import type { CallerContext } from "../mcp/registry";

const WINDOW_MS = 60_000;
/** One refused call normally prepares twice: once to look for an approval, once to admit. */
const MAX_PREPARATIONS = 20;
const MAX_CALLERS = 256;

type Attempt = Pick<CallerContext, "caller" | "now">;

/** Bounds the review work one caller's refused calls can cause. It grants nothing: `false` only
 * means this call gets the ordinary refusal, with no preparation, claim, admission or notice.
 * Refused attempts are not counted, so a caller that keeps resending still gets through once per
 * window slot. At most MAX_CALLERS callers of MAX_PREPARATIONS times each are remembered. */
export function createReviewAttemptBudget(): (attempt: Attempt) => boolean {
  const spent = new Map<string, number[]>();
  let lastNow = 0;
  return ({ caller, now }) => {
    try {
      const at = (now ?? Date.now)();
      if (!caller || !Number.isSafeInteger(at) || at < 0) return false;
      // The wall clock can step back; the window never does.
      lastNow = Math.max(lastNow, at);
      const current = (spent.get(caller) ?? []).filter((time) => time > lastNow - WINDOW_MS);
      if (current.length >= MAX_PREPARATIONS) return false;
      if (!spent.has(caller) && spent.size >= MAX_CALLERS) {
        for (const [other, times] of spent) {
          if (times.every((time) => time <= lastNow - WINDOW_MS)) spent.delete(other);
        }
        if (spent.size >= MAX_CALLERS) return false;
      }
      current.push(lastNow);
      spent.set(caller, current);
      return true;
    } catch {
      return false;
    }
  };
}
