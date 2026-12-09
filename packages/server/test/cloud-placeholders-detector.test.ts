// The metadata call behind placeholder-aware indexing, at its three layers: the server's loader
// (which module answers, and what happens when none can), the native package's entry, and the
// package's pure-JS fallback. Node's fs.Stats carries neither st_flags nor the Windows file
// attributes, so the fallback has no signal: it reports no placeholder and touches no file.
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPlaceholderDetector, PLACEHOLDER_BATCH } from "../src/vault/cloud-placeholders";
import { makeTempDir, rmTemp } from "./tmp";

const requireCjs = createRequire(import.meta.url);
const NO_ENV = {} as NodeJS.ProcessEnv;

interface NativeEntry {
  nativeLoaded: boolean;
  cloudPlaceholders(paths: string[]): boolean[];
  CLOUD_PLACEHOLDER_DETECTION: true | undefined;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

describe("loadPlaceholderDetector: the strict call", () => {
  it("throws where the lenient call answers no placeholder", () => {
    const boom = loadPlaceholderDetector(NO_ENV, () => ({
      cloudPlaceholders: () => {
        throw new Error("boom");
      },
      CLOUD_PLACEHOLDER_DETECTION: true,
    }));
    expect(boom.detect(["/v/a.md"])).toEqual([false]);
    expect(() => boom.strict(["/v/a.md"])).toThrow(/metadata call failed/);
    const short = loadPlaceholderDetector(NO_ENV, () => ({
      cloudPlaceholders: () => [],
      CLOUD_PLACEHOLDER_DETECTION: true,
    }));
    expect(() => short.strict(["/v/a.md"])).toThrow(/metadata call failed/);
    const fine = loadPlaceholderDetector(NO_ENV, () => ({
      cloudPlaceholders: (paths: string[]) => paths.map(() => true),
      CLOUD_PLACEHOLDER_DETECTION: true,
    }));
    expect(fine.strict(["/v/a.md"])).toEqual([true]);
  });
});

describe("loadPlaceholderDetector", () => {
  it("uses the compiled module's batched call and reports detection as compiled", () => {
    const call = vi.fn((paths: string[]) => paths.map((p) => p.endsWith("cloud.md")));
    const loaded = loadPlaceholderDetector(NO_ENV, () => ({
      cloudPlaceholders: call,
      CLOUD_PLACEHOLDER_DETECTION: true,
    }));
    expect(loaded.compiled).toBe(true);
    expect(loaded.detect(["/v/a.md", "/v/cloud.md"])).toEqual([false, true]);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("splits a large walk into bounded calls and keeps the answers in order", () => {
    const call = vi.fn((paths: string[]) => paths.map((p) => p.endsWith("7.md")));
    const { detect } = loadPlaceholderDetector(NO_ENV, () => ({
      cloudPlaceholders: call,
      CLOUD_PLACEHOLDER_DETECTION: true,
    }));
    const paths = Array.from({ length: PLACEHOLDER_BATCH + 10 }, (_, i) => `/v/${i}.md`);
    const flags = detect(paths);
    expect(call).toHaveBeenCalledTimes(2);
    expect(flags.length).toBe(paths.length);
    expect(flags.every((f, i) => f === paths[i]?.endsWith("7.md"))).toBe(true);
  });

  it("reports no placeholder when the module is absent, forced off, or is the JS fallback", () => {
    const absent = loadPlaceholderDetector(NO_ENV, () => {
      throw new Error("Cannot find module");
    });
    const forced = loadPlaceholderDetector(
      { RELIQUARY_TC_FORCE_JS_FALLBACK: "1" } as NodeJS.ProcessEnv,
      () => ({ cloudPlaceholders: () => [true], CLOUD_PLACEHOLDER_DETECTION: true }),
    );
    const fallback = loadPlaceholderDetector(NO_ENV, () => ({ cloudPlaceholders: () => [false] }));
    for (const loaded of [absent, forced, fallback]) {
      expect(loaded.compiled).toBe(false);
      expect(loaded.detect(["/v/a.md"])).toEqual([false]);
    }
  });

  it("a call that throws or answers with the wrong length reports no placeholder", () => {
    for (const cloudPlaceholders of [
      () => {
        throw new Error("boom");
      },
      () => [true],
    ]) {
      const { detect } = loadPlaceholderDetector(NO_ENV, () => ({
        cloudPlaceholders,
        CLOUD_PLACEHOLDER_DETECTION: true,
      }));
      expect(detect(["/v/a.md", "/v/b.md"])).toEqual([false, false]);
    }
  });
});

describe("packages/native: the cloudPlaceholders export", () => {
  const fb = requireCjs("../../native/fallback.js") as Pick<NativeEntry, "cloudPlaceholders">;
  const entry = requireCjs("../../native/index.js") as NativeEntry;

  it("the JS fallback answers false for every path and touches none of them", () => {
    // A path that does not exist: anything that stat'ed or opened it would throw.
    expect(fb.cloudPlaceholders(["/no/such/dir/a.md", "/no/such/dir/b.md"])).toEqual([
      false,
      false,
    ]);
    expect(fb.cloudPlaceholders([])).toEqual([]);
  });

  it("the package entry always exports the call, and flags detection only on a compiled binary", () => {
    expect(typeof entry.cloudPlaceholders).toBe("function");
    if (!entry.nativeLoaded) expect(entry.CLOUD_PLACEHOLDER_DETECTION).toBeUndefined();
  });

  it("an ordinary local file is not a placeholder, on either backend", () => {
    const root = makeTempDir("obtc-placeholder-detect-");
    cleanups.push(() => rmTemp(root));
    mkdirSync(join(root, "n"));
    const local = join(root, "n", "local.md");
    writeFileSync(local, "# local\n");
    expect(entry.cloudPlaceholders([local, join(root, "n", "missing.md")])).toEqual([false, false]);
  });
});
