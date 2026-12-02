import { describe, expect, it, vi } from "vitest";
import { createEmbeddingProvider } from "../src/index.js";

describe("in-process idle release", () => {
  it("waits for overlapping embeddings, releases once idle, and reloads on demand", async () => {
    vi.useFakeTimers();
    try {
      const dispose = vi.fn(async () => {});
      let finish!: () => void;
      const blocker = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const extractor = vi.fn(async (texts: string[]) => {
        if (texts.includes("slow")) await blocker;
        return { tolist: () => texts.map(() => [1]) };
      });
      const load = vi.fn(async () => ({ extractor, dispose }));
      const provider = createEmbeddingProvider({ idleReleaseSeconds: 1 }, load);
      const sibling = createEmbeddingProvider({ idleReleaseSeconds: 1 }, load);
      const slow = provider.embed(["slow"]);
      await sibling.embed(["fast"]);
      expect(load).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(dispose).not.toHaveBeenCalled();
      finish();
      await slow;
      await vi.advanceTimersByTimeAsync(999);
      expect(dispose).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(await provider.embed(["again"])).toEqual([[1]]);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not load a replacement until asynchronous disposal completes", async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const blocker = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const dispose = vi.fn(() => blocker);
      const load = vi.fn(async () => ({
        extractor: async () => ({ tolist: () => [[1]] }),
        dispose,
      }));
      const provider = createEmbeddingProvider({ idleReleaseSeconds: 1 }, load);
      await provider.embed(["a"]);
      await vi.advanceTimersByTimeAsync(1000);
      const next = provider.embed(["b"]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(load).toHaveBeenCalledTimes(1);
      finish();
      await next;
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not dispose when disabled", async () => {
    vi.useFakeTimers();
    try {
      const dispose = vi.fn(async () => {});
      const provider = createEmbeddingProvider({}, async () => ({
        extractor: async () => ({ tolist: () => [[1]] }),
        dispose,
      }));
      await provider.embed(["a"]);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(dispose).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps opt-in and default-off sessions separate", async () => {
    vi.useFakeTimers();
    try {
      const dispose = vi.fn(async () => {});
      const load = vi.fn(async () => ({
        extractor: async () => ({ tolist: () => [[1]] }),
        dispose,
      }));
      const enabled = createEmbeddingProvider({ idleReleaseSeconds: 1 }, load);
      const disabled = createEmbeddingProvider({}, load);
      await enabled.embed(["a"]);
      await disabled.embed(["b"]);
      expect(load).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1000);
      expect(dispose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries after a transient load failure", async () => {
    vi.useFakeTimers();
    try {
      const load = vi
        .fn(async () => ({
          extractor: async () => ({ tolist: () => [[1]] }),
          dispose: async () => {},
        }))
        .mockRejectedValueOnce(new Error("unavailable"));
      const provider = createEmbeddingProvider({ idleReleaseSeconds: 1 }, load);
      await expect(provider.embed(["a"])).rejects.toThrow("unavailable");
      await expect(provider.embed(["b"])).resolves.toEqual([[1]]);
      expect(load).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
