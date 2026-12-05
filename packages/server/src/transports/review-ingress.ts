import { createHmac, randomBytes } from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";
import { socketClientIp } from "../auth/client-ip";
import { REVIEW_RESPONSE_HEADERS } from "../auth/review-page";

const WINDOW_MS = 60_000;
const MAX_SOURCE_ATTEMPTS = 48;
const MAX_SERVICE_ATTEMPTS = 160;
const MAX_IN_FLIGHT = 16;

/** Separate ingress budget, including requests that never authenticate. */
export function createReviewIngress(
  now: () => number,
  sourceOf: (c: Context) => string | undefined = socketClientIp,
  available: (c: Context) => boolean = () => true,
) {
  const key = randomBytes(32);
  let attempts: { at: number; source: string }[] = [];
  let active = 0;
  let lastNow = 0;
  let closed = false;
  const middleware: MiddlewareHandler = async (c, next) => {
    for (const [header, value] of Object.entries(REVIEW_RESPONSE_HEADERS)) c.header(header, value);
    if (closed) return c.text("Review unavailable", 404);
    try {
      if (!available(c)) return c.text("Review unavailable", 404);
      const at = now();
      if (!Number.isSafeInteger(at) || at < lastNow) return c.text("Review unavailable", 404);
      lastNow = at;
      attempts = attempts.filter((entry) => entry.at > at - WINDOW_MS);
      const source = createHmac("sha256", key)
        .update(sourceOf(c) ?? "")
        .digest("base64url");
      if (
        active >= MAX_IN_FLIGHT ||
        attempts.length >= MAX_SERVICE_ATTEMPTS ||
        attempts.filter((entry) => entry.source === source).length >= MAX_SOURCE_ATTEMPTS
      ) {
        c.header("Retry-After", "60");
        return c.text("Review temporarily unavailable", 429);
      }
      attempts.push({ at, source });
      active++;
      try {
        await next();
      } finally {
        active--;
      }
    } catch {
      return c.text("Review unavailable", 404);
    }
  };
  return {
    middleware,
    isOpen: () => !closed,
    close: () => {
      closed = true;
      attempts = [];
      key.fill(0);
    },
  };
}
