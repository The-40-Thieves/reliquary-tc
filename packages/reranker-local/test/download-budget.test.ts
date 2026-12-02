import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  armDownloadDeadline,
  checkedDownloadBytes,
  fetchAndVerifyModel,
} from "../src/model-fetch.js";

describe("manifest byte budget", () => {
  it("counts bytes through the exact manifest size", () => {
    expect(checkedDownloadBytes(0, 2, 5)).toBe(2);
    expect(checkedDownloadBytes(2, 3, 5)).toBe(5);
    expect(checkedDownloadBytes(5, 0, 5)).toBe(5);
  });

  it("rejects a count above the manifest size before writing", () => {
    expect(() => checkedDownloadBytes(4, 2, 5)).toThrow(/size/);
  });
});

describe("download deadline", () => {
  it("aborts at the configured deadline and can be cleared before expiry", () => {
    vi.useFakeTimers();
    try {
      const expired = new AbortController();
      const active = new AbortController();
      armDownloadDeadline(expired, 100, "headers");
      const clear = armDownloadDeadline(active, 100, "headers");
      vi.advanceTimersByTime(99);
      expect(expired.signal.aborted).toBe(false);
      clear();
      vi.advanceTimersByTime(1);
      expect(expired.signal.reason).toEqual(new Error("download headers deadline exceeded"));
      expect(active.signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("small verified transfers", () => {
  const content = "hello";
  const spec = {
    modelId: "fixture/model",
    revision: "revision",
    pinnedFiles: [
      {
        path: "file.txt",
        sizeBytes: 5,
        sha256: createHash("sha256").update(content).digest("hex"),
      },
    ],
  };

  it("publishes exact bytes and passes an abort signal to fetch", async () => {
    const root = await mkdtemp(join(tmpdir(), "model-budget-"));
    try {
      const fetchFn = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        expect(init?.signal).toBeInstanceOf(AbortSignal);
        expect(init?.signal?.aborted).toBe(false);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("he"));
              controller.enqueue(new TextEncoder().encode("llo"));
              controller.close();
            },
          }),
          { headers: { "content-length": "5" } },
        );
      }) as unknown as typeof fetch;
      const result = await fetchAndVerifyModel(root, { ...spec, fetchFn });
      expect(await readFile(join(result, "file.txt"), "utf8")).toBe(content);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cleans staging and lock after a short finite file fails verification", async () => {
    const root = await mkdtemp(join(tmpdir(), "model-budget-"));
    try {
      const fetchFn = vi.fn(async () => new Response("hi")) as unknown as typeof fetch;
      await expect(fetchAndVerifyModel(root, { ...spec, fetchFn })).rejects.toThrow(
        /size 2 != expected 5/,
      );
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(await readdir(join(root, spec.modelId))).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
