// What the `/boards` mount reads of a request body: less, and for a shorter time, without a bearer
// token.
import { afterEach, describe, expect, it, vi } from "vitest";
import { appWith, BOARD, call, fakeHost, routesOver, rpc } from "./boards-harness";

const access = {
  caller: () => Promise.resolve({ agent: "codex@cave", persona: "writer" }),
  member: () => true,
  mayWrite: () => true,
};
const { app } = appWith({ mode: "none" } as never, {
  ids: [BOARD],
  scopes: () => [],
  personasAt: () => undefined,
  fetch: routesOver(fakeHost(), access),
});

const PATHS = ["mcp", "a2a", "mcp?token=t"].map((path) => `/boards/${BOARD}/${path}`);
const KIB = 1024;

/** A POST of a tool call; `bearer` undefined sends no Authorization header. */
const post = (path: string, bearer: string | undefined, body: string | ReadableStream) => {
  const { headers } = rpc(path, bearer ?? "", {});
  if (bearer === undefined) headers.delete("authorization");
  const init = { method: "POST", headers, body, duplex: "half" };
  return app.request(`http://localhost${path}`, init as RequestInit);
};
/** A `ready` call padded to `bytes`. */
const padded = (bytes: number) => JSON.stringify(call("ready", { board: BOARD })).padEnd(bytes);
/** The same bytes with no declared length. */
const streamed = (text: string) => new Blob([text]).stream();

afterEach(() => {
  vi.useRealTimers();
});

describe("a request body at /boards", () => {
  it.each(PATHS)("over 512 KiB is refused at %s without a token", async (path) => {
    for (const body of [padded(512 * KIB + 1), streamed(padded(512 * KIB + 1))]) {
      const res = await post(path, undefined, body);
      expect(res.status).toBe(413);
      expect(res.headers.get("connection")).toBe("close");
      expect(await res.json()).toEqual({
        error: "too_large",
        message: "the request body is over 524288 bytes",
        details: { limit: 512 * KIB },
      });
    }
    // One of that size is read, and told that it needs a token.
    expect((await post(path, undefined, padded(512 * KIB))).status).toBe(401);
  });

  it("is read up to 4 MiB with a token", async () => {
    const [path = ""] = PATHS;
    expect((await post(path, "t", padded(512 * KIB + 1))).status).toBe(200);
    const res = await post(path, "t", padded(4096 * KIB + 1));
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({
      error: "too_large",
      details: { limit: 4096 * KIB },
    });
  });

  it.each([
    ["10 s without a token", undefined, 10_000],
    ["30 s with one", "t", 30_000],
  ])("that stops arriving is given up after %s", async (_name, bearer, ms) => {
    vi.useFakeTimers();
    const stalled = new ReadableStream({
      start: (body) => body.enqueue(new TextEncoder().encode("{")),
    });
    const [path = ""] = PATHS;
    const settled = vi.fn();
    const answer = Promise.resolve(post(path, bearer, stalled)).finally(settled);
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const res = await answer;
    expect(res.status).toBe(408);
    expect(res.headers.get("connection")).toBe("close");
    expect(await res.json()).toMatchObject({ error: "bad_request" });
  });
});
