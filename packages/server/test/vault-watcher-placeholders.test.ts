// The vault watch leaves online-only cloud files alone. A sync client that evicts a note changes
// the file, so the watch hears about it; reading the note then would download it straight back.
// The metadata call is faked: a real placeholder needs a sync client.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withoutPlaceholders } from "../src/vault/cloud-placeholders";
import { startVaultWatch } from "../src/vault/watcher";
import { stallTimeout } from "./stall-timeouts";
import { makeTempDir, rmTemp } from "./tmp";

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

/** FSEvents arms a recursive watch asynchronously (see vault-watcher.test.ts). */
const arm = (): Promise<void> => new Promise((r) => setTimeout(r, 400));

describe("withoutPlaceholders", () => {
  it("drops the flagged paths in one metadata call and keeps the order of the rest", () => {
    const root = join("vault", "root");
    const detect = vi.fn((abs: readonly string[]) => abs.map((p) => p.endsWith("cloud.md")));
    expect(withoutPlaceholders(root, ["a.md", "n/cloud.md", "z.md"], detect)).toEqual([
      "a.md",
      "z.md",
    ]);
    expect(detect).toHaveBeenCalledTimes(1);
    expect(detect.mock.calls[0]?.[0]).toEqual(
      ["a.md", "n/cloud.md", "z.md"].map((r) => join(root, r)),
    );
  });
});

describe("startVaultWatch and a cloud placeholder", () => {
  function watching(detectPlaceholders: false | ((abs: readonly string[]) => boolean[])) {
    const root = makeTempDir("tc-watch-placeholder-");
    const upserts: string[] = [];
    const deletes: string[] = [];
    const stop = startVaultWatch({
      targets: [{ vaultId: "v1", root }],
      debounceMs: 50,
      onUpsert: (_v, rel) => upserts.push(rel),
      onDelete: (_v, rel) => deletes.push(rel),
      detectPlaceholders,
    });
    cleanups.push(stop, () => rmTemp(root));
    return { root, upserts, deletes };
  }
  const flagCloud = (abs: readonly string[]) => abs.map((p) => p.endsWith("cloud.md"));

  it(
    "a changed placeholder is neither read nor de-indexed; a local note beside it is upserted",
    async () => {
      const w = watching(flagCloud);
      await arm();
      writeFileSync(join(w.root, "cloud.md"), "stand-in for an evicted note", "utf8");
      writeFileSync(join(w.root, "local.md"), "local", "utf8");
      await vi.waitFor(() => expect(w.upserts).toContain("local.md"), {
        timeout: stallTimeout(5000),
        interval: 20,
      });
      await new Promise((r) => setTimeout(r, 250)); // room for a late, unwanted call
      expect(w.upserts).not.toContain("cloud.md");
      expect(w.deletes).not.toContain("cloud.md");
    },
    stallTimeout(8000),
  );

  it(
    "detectPlaceholders: false (the download setting) reads every changed note",
    async () => {
      const w = watching(false);
      await arm();
      writeFileSync(join(w.root, "cloud.md"), "read anyway", "utf8");
      await vi.waitFor(() => expect(w.upserts).toContain("cloud.md"), {
        timeout: stallTimeout(5000),
        interval: 20,
      });
    },
    stallTimeout(8000),
  );
});
