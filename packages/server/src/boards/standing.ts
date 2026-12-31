// Whether a caller that keeps a connection open, a wake stream or an inbox call that waits, may still
// keep it. A revocation is not announced to this process, so the check is repeated for as long as
// somebody listens, and a token that expired meanwhile fails it too. Personas and folder ACLs do not
// change while the server runs.
import type { TokenStanding } from "@the-40-thieves/caravanserai-core/mcp";
import { type BoardAccess, type BoardCaller, type BoardEndpoint, memberAt } from "./access";

/** Time between two checks, so how long a caller refused by now may still be listening. */
export const RECHECK_MS = 3_000;
/**
 * Failed checks in a row after which nobody listens on. A check that fails says nothing about the
 * token, so the last answer holds through a short outage of what it needs. Through a long one it must
 * not: `current` then throws, which ends the stream or the wait as a server error and not as a refused
 * token. The client keeps its token, and its next request is checked anew.
 */
export const MAX_FAILED_CHECKS = 10;

/** `memberAt`, with the caller's standing for the handlers that hold a connection open. */
export async function standingMemberAt(
  access: BoardAccess,
  token: string,
  board: string,
  endpoint: BoardEndpoint,
): Promise<(BoardCaller & { standing: TokenStanding }) | undefined> {
  const check = () => memberAt(access, token, board, endpoint);
  const caller = await check();
  return caller && { ...caller, standing: standingOf(caller, check) };
}

function standingOf(
  caller: BoardCaller,
  check: () => Promise<BoardCaller | undefined>,
): TokenStanding {
  const listeners = new Set<() => void>();
  let good = true;
  let failed = 0;
  let failure: unknown;
  let asking = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const tell = () => {
    for (const listener of [...listeners]) listener();
  };
  const fail = (error: unknown) => {
    failure = error;
    failed += 1;
    if (failed >= MAX_FAILED_CHECKS) tell();
  };
  const ask = async () => {
    // A check that hangs counts as one that fails, and is not joined by others.
    if (asking) return fail(new Error("the token check does not answer"));
    asking = true;
    try {
      const now = await check();
      failed = 0;
      const was = good;
      good = now?.agent === caller.agent;
      if (good !== was) tell();
    } catch (error) {
      fail(error);
    } finally {
      asking = false;
    }
  };
  return {
    current() {
      if (failed >= MAX_FAILED_CHECKS) throw failure;
      return good ? caller : undefined;
    },
    onChange(listener) {
      listeners.add(listener);
      timer ??= setInterval(() => void ask(), RECHECK_MS).unref();
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        clearInterval(timer);
        timer = undefined;
      };
    },
    ...(caller.expiresAt !== undefined ? { expiresAt: caller.expiresAt } : {}),
  };
}
