// What the `/boards` mount reads of a request body: nothing before the token is checked, and then
// as much as `/mcp` does.
import { afterEach, describe, expect, it, vi } from "vitest";
import { appWith, BOARD, call, fakeHost, routesOver, rpc } from "./boards-harness";

const GOOD = { agent: "codex@cave", persona: "writer" };
/** The token "t" is good, "down" cannot be checked, and any other is refused. */
const caller = vi.fn((token: string) =>
  token === "down"
    ? Promise.reject(new Error("no keys"))
    : Promise.resolve(token === "t" ? GOOD : undefined),
);
const access = {
  caller,
  member: () => true,
  mayWrite: () => true,
};
const ready = vi.fn(() => Promise.resolve({ ok: {} }));
const { app } = appWith({ mode: "none" } as never, {
  ids: [BOARD],
  scopes: () => [],
  personasAt: () => undefined,
  fetch: routesOver(fakeHost({ ready }), access),
});

const PATHS = ["mcp", "a2a", "mcp?token=t"].map((path) => `/boards/${BOARD}/${path}`);
const [MCP = "", A2A = ""] = PATHS;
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

/** An endless body, and how much of it was asked for. */
const endless = () => {
  let bytes = 0;
  const chunk = new Uint8Array(64 * KIB);
  const pull = (body: ReadableStreamDefaultController) => {
    bytes += chunk.length;
    body.enqueue(chunk);
  };
  return { body: new ReadableStream({ pull }, { highWaterMark: 0 }), read: () => bytes };
};

describe("a request body at /boards", () => {
  it.each(PATHS)("is not read at %s from a caller with no good token", async (path) => {
    for (const [bearer, status] of [
      [undefined, 401],
      ["x", 401],
      ["down", 503],
    ] as const) {
      const { body, read } = endless();
      expect([bearer, (await post(path, bearer, body)).status, read()]).toEqual([
        bearer,
        status,
        0,
      ]);
      // Nor does its size change the answer.
      expect((await post(path, bearer, padded(4096 * KIB + 1))).status).toBe(status);
    }
  });

  it("is not read at an address that takes none", async () => {
    const { body, read } = endless();
    expect((await post(`/boards/${BOARD}/nothing`, "t", body)).status).toBe(404);
    expect(read()).toBe(0);
  });

  it.each([MCP, A2A])("is read at %s between two checks of a good token", async (path) => {
    caller.mockClear();
    const checked: number[] = [];
    const body = new ReadableStream({
      pull(to) {
        checked.push(caller.mock.calls.length);
        to.enqueue(new TextEncoder().encode(padded(512 * KIB + 1)));
        to.close();
      },
    });
    expect((await post(path, "t", body)).status).toBe(200);
    expect(checked).toEqual([1]);
    expect(caller).toHaveBeenCalledTimes(2);
  });

  it.each([MCP, A2A])("at %s does not outlast the token it came with", async (path) => {
    for (const [now, status] of [
      [() => Promise.resolve(undefined), 401],
      [() => Promise.reject(new Error("no keys")), 503],
    ] as const) {
      ready.mockClear();
      caller.mockClear().mockResolvedValueOnce(GOOD).mockImplementationOnce(now);
      expect((await post(path, "t", padded(KIB))).status).toBe(status);
      expect(caller).toHaveBeenCalledTimes(2);
      expect(ready).not.toHaveBeenCalled();
    }
  });

  it.each([MCP, A2A])("is read up to 4 MiB at %s", async (path) => {
    for (const body of [padded(4096 * KIB + 1), streamed(padded(4096 * KIB + 1))]) {
      const res = await post(path, "t", body);
      expect(res.status).toBe(413);
      expect(res.headers.get("connection")).toBe("close");
      expect(await res.json()).toEqual({
        error: "too_large",
        message: "the request body is over 4194304 bytes",
        details: { limit: 4096 * KIB },
      });
    }
  });

  it("that stops arriving is given up after 30 s", async () => {
    vi.useFakeTimers();
    const stalled = new ReadableStream({
      start: (body) => body.enqueue(new TextEncoder().encode("{")),
    });
    const settled = vi.fn();
    const answer = Promise.resolve(post(MCP, "t", stalled)).finally(settled);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const res = await answer;
    expect(res.status).toBe(408);
    expect(res.headers.get("connection")).toBe("close");
    expect(await res.json()).toMatchObject({ error: "bad_request" });
  });
});
