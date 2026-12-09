// index.cloud-placeholders: how many notes of each vault are online-only cloud files right now, and
// whether this host can tell at all. The metadata call is faked (a real placeholder needs a sync
// client), the same seam the index-pass tests use.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CapabilityProfile } from "../src/capability";
import {
  cloudPlaceholdersViewFor,
  indexDoctorViews,
} from "../src/cli/commands/doctor-index-probes";
import {
  type CloudPlaceholderState,
  type CloudPlaceholdersView,
  cloudPlaceholdersCheck,
  probeCloudPlaceholders,
} from "../src/doctor/cloud-placeholders";
import { assembleDoctorReport } from "../src/doctor/run";
import { makeTempDir, rmTemp } from "./tmp";

// Counts every content read of a note. The real call still runs.
const contentReads = vi.hoisted(() => ({ paths: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const noting =
    <A extends unknown[], R>(fn: (...a: A) => R) =>
    (...a: A): R => {
      if (String(a.at(0)).endsWith(".md")) contentReads.paths.push(String(a.at(0)));
      return fn(...a);
    };
  const readdir = real.readdirSync as (...a: unknown[]) => unknown;
  return {
    ...real,
    // A folder named "locked" cannot be listed, as one the process has no right to read.
    readdirSync: (...a: unknown[]): unknown => {
      if (String(a.at(0)).endsWith("locked")) throw new Error("EACCES: permission denied");
      return readdir(...a);
    },
    readFileSync: noting(real.readFileSync as (...a: unknown[]) => unknown),
    openSync: noting(real.openSync as (...a: unknown[]) => number),
    createReadStream: noting(real.createReadStream as (...a: unknown[]) => unknown),
  };
});

const ctx = { serverVersion: "test" };
const temps: string[] = [];
afterEach(() => {
  for (const t of temps.splice(0)) rmTemp(t);
  contentReads.paths.length = 0;
});

function makeVault(files: Record<string, string>): string {
  const root = makeTempDir("obtc-doctor-placeholders-");
  temps.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(root, rel, ".."), { recursive: true });
    writeFileSync(join(root, rel), body);
  }
  contentReads.paths.length = 0;
  return root;
}

/** A metadata call that flags every path ending in one of `tails`. */
const flagging = (...tails: string[]) =>
  vi.fn((abs: readonly string[]) =>
    abs.map((p) => tails.some((t) => p.replaceAll("\\", "/").endsWith(t))),
  );

const view = (over: Partial<CloudPlaceholdersView>): CloudPlaceholdersView => ({
  mode: "skip",
  detection: true,
  platform: "darwin",
  ...over,
});
const run = (over: Partial<CloudPlaceholdersView>) => cloudPlaceholdersCheck(view(over)).run(ctx);
const state = (over: Partial<CloudPlaceholderState>): CloudPlaceholderState => ({
  vaultId: "main",
  notes: 10,
  placeholders: 0,
  samplePaths: [],
  ...over,
});

describe("index.cloud-placeholders check", () => {
  it("is ok and says 'not probed' when detection works and no probe was attached", async () => {
    const r = await run({});
    expect(r.status).toBe("ok");
    expect(r.summary).toContain("not probed");
    expect(r.summary).toContain("doctor --probe");
  });

  it("is ok when no vault holds an online-only note", async () => {
    const r = await run({ probe: () => [state({})] });
    expect(r.status).toBe("ok");
    expect(r.summary).toContain("no online-only notes");
    expect(r.details?.counts).toEqual(["main=0/10"]);
  });

  it("warns with the count and says what it means when indexing skips them", async () => {
    const r = await run({
      probe: () => [
        state({ placeholders: 3, samplePaths: ["n/b.md", "n/c.md"] }),
        state({ vaultId: "work", notes: 4 }),
      ],
    });
    expect(r.status).toBe("warning");
    expect(r.summary).toContain("3 online-only note(s)");
    expect(r.issues?.join(" ")).toContain("vault main: 3 of 10");
    expect(r.issues?.join(" ")).toContain("n/b.md");
    expect(r.issues?.join(" ")).not.toContain("vault work");
    expect(r.remediation).toContain("not indexed or searchable until they are downloaded");
    expect(r.remediation).toContain('indexing.cloudPlaceholders is set to "download"');
    expect(r.details?.counts).toEqual(["main=3/10", "work=0/4"]);
  });

  it('says indexing will download them when indexing.cloudPlaceholders is "download"', async () => {
    const r = await run({
      mode: "download",
      probe: () => [state({ placeholders: 2, samplePaths: ["a.md"] })],
    });
    expect(r.status).toBe("ok");
    expect(r.summary).toContain("2 online-only note(s)");
    expect(r.summary).toContain("the next index pass downloads them");
    expect(r.notes?.join(" ")).toContain("vault main: 2 of 10");
    expect(r.remediation).toBeUndefined();
  });
});

describe("index.cloud-placeholders check: detection and faults", () => {
  it("warns, and never fails, when detection is off on a host that has placeholders", async () => {
    for (const platform of ["darwin", "win32"]) {
      const probe = vi.fn(() => [state({})]);
      const r = await run({ detection: false, platform, probe });
      expect(r.status).toBe("warning");
      expect(r.summary).toContain("detection is off");
      expect(r.summary).toContain("downloads them");
      expect(r.issues?.join(" ")).toContain("cannot be told apart");
      expect(r.remediation).toContain("native module");
      expect(r.remediation).toContain("RELIQUARY_TC_FORCE_JS_FALLBACK");
      expect(r.details?.detection).toBe("off");
      // A count from a detector that cannot answer would read as "none": it is not taken.
      expect(probe).not.toHaveBeenCalled();
    }
  });

  it('detection off with "download" is ok: indexing reads every note either way', async () => {
    const r = await run({ detection: false, mode: "download" });
    expect(r.status).toBe("ok");
    expect(r.summary).toContain("detection is off");
    expect(r.summary).toContain("reads every note");
  });

  it("is ok without detection on a platform that has no online-only file state", async () => {
    const r = await run({ detection: false, platform: "linux" });
    expect(r.status).toBe("ok");
    expect(r.summary).toContain("linux");
    expect(r.issues).toBeUndefined();
  });

  it("warns naming the fault when a vault could not be walked", async () => {
    const r = await run({
      probe: () => [state({ notes: 0, error: "vault root is a symlink" })],
    });
    expect(r.status).toBe("warning");
    expect(r.issues?.join(" ")).toContain("vault main: placeholder probe failed: vault root");
    expect(r.details?.counts).toEqual(["main=ERROR"]);
  });

  it("is ok on an empty probe result: no vault to inspect", async () => {
    const r = await run({ probe: () => [] });
    expect(r.status).toBe("ok");
    expect(r.summary).toContain("no vault");
  });
});

const FILES = {
  "n/a.md": "# A\n",
  "n/b.md": "# B\n",
  "n/c.md": "# C\n",
  "n/pic.png": "not a note",
  "hidden/d.md": "# D\n",
};

describe("probeCloudPlaceholders", () => {
  it("counts the flagged notes in one metadata call and samples their paths", () => {
    const root = makeVault(FILES);
    const detect = flagging("n/b.md", "n/c.md");
    const states = probeCloudPlaceholders([{ id: "main", root, isReadable: () => true }], detect);
    expect(states).toEqual([
      { vaultId: "main", notes: 4, placeholders: 2, samplePaths: ["n/b.md", "n/c.md"] },
    ]);
    expect(detect).toHaveBeenCalledTimes(1);
    const asked = (detect.mock.calls.at(0)?.at(0) ?? []).map((p) => p.replaceAll("\\", "/"));
    expect(asked.every((p) => p.endsWith(".md"))).toBe(true);
    expect(asked.some((p) => p.endsWith("n/pic.png"))).toBe(false);
  });

  it("asks only about notes the index would hold: readable and not excluded", () => {
    const root = makeVault(FILES);
    const detect = flagging("n/a.md", "n/b.md", "hidden/d.md");
    const states = probeCloudPlaceholders(
      [
        {
          id: "main",
          root,
          isReadable: (rel) => !rel.startsWith("hidden/"),
          exclusion: { isExcluded: (rel) => rel === "n/a.md" },
        },
      ],
      detect,
    );
    expect(states.at(0)?.notes).toBe(2);
    expect(states.at(0)?.placeholders).toBe(1);
    expect(states.at(0)?.samplePaths).toEqual(["n/b.md"]);
  });
});

describe("probeCloudPlaceholders: reads and faults", () => {
  it("reads no note's content", () => {
    const root = makeVault(FILES);
    probeCloudPlaceholders([{ id: "main", root, isReadable: () => true }], flagging("n/b.md"));
    expect(contentReads.paths).toEqual([]);
  });

  it("caps the sample at five paths", () => {
    const files = Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [`n/${i}.md`, "x\n"] as const),
    );
    const root = makeVault(files);
    const states = probeCloudPlaceholders([{ id: "main", root, isReadable: () => true }], (abs) =>
      abs.map(() => true),
    );
    expect(states.at(0)?.placeholders).toBe(8);
    expect(states.at(0)?.samplePaths).toHaveLength(5);
  });

  it("carries one vault's fault as its error and still answers for the others", () => {
    const root = makeVault(FILES);
    const states = probeCloudPlaceholders(
      [
        { id: "gone", root: join(root, "no-such-dir"), isReadable: () => true },
        {
          id: "throws",
          root,
          isReadable: () => {
            throw new Error("acl boom");
          },
        },
        { id: "main", root, isReadable: () => true },
      ],
      flagging("n/b.md"),
    );
    expect(states.find((s) => s.vaultId === "throws")?.error).toContain("acl boom");
    expect(states.find((s) => s.vaultId === "main")?.placeholders).toBe(1);
    const gone = states.find((s) => s.vaultId === "gone");
    expect(gone?.error).toContain("could not be listed");
  });
});

describe("probeCloudPlaceholders: a count that cannot be trusted", () => {
  it("is an error, not zero, when the metadata call throws or answers short", () => {
    const root = makeVault(FILES);
    const vault = { id: "main", root, isReadable: () => true };
    const throwing = probeCloudPlaceholders([vault], () => {
      throw new Error("native call failed");
    });
    expect(throwing.at(0)?.error).toContain("native call failed");
    const short = probeCloudPlaceholders([vault], () => [true]);
    expect(short.at(0)?.error).toContain("different number of files");
    expect(short.at(0)?.placeholders).toBe(0);
  });

  it("counts what it can and says how many folders it could not list", async () => {
    const root = makeVault({ ...FILES, "locked/e.md": "# E\n" });
    const states = probeCloudPlaceholders(
      [{ id: "main", root, isReadable: () => true }],
      flagging("n/b.md"),
    );
    expect(states.at(0)).toMatchObject({ notes: 4, placeholders: 1, unlistedDirs: 1 });
    const none = await run({ probe: () => [state({ unlistedDirs: 2 })] });
    expect(none.status).toBe("warning");
    expect(none.issues?.join(" ")).toContain("vault main: 2 folder(s) could not be listed");
    expect(none.details?.counts).toEqual(["main=0/10 (incomplete)"]);
  });
});

describe("cloudPlaceholdersViewFor (the doctor CLI's view)", () => {
  const configFor = (root: string, cloudPlaceholders?: "skip" | "download") =>
    ServerConfigSchema.parse({
      vaults: [{ id: "main", path: root }],
      cacheDir: join(root, ".cache-elsewhere"),
      ...(cloudPlaceholders ? { indexing: { cloudPlaceholders } } : {}),
    });

  it("attaches the count only under --probe, and runs the detector it is given", async () => {
    const root = makeVault({ "n/a.md": "# A\n", "n/b.md": "# B\n" });
    const detect = flagging("n/b.md");
    const host = { detection: true, detect, platform: "darwin" };
    const offline = cloudPlaceholdersViewFor(configFor(root), false, host);
    expect(offline.probe).toBeUndefined();
    expect(offline.mode).toBe("skip");
    const probed = cloudPlaceholdersViewFor(configFor(root), true, host);
    const r = await cloudPlaceholdersCheck(probed).run(ctx);
    expect(r.status).toBe("warning");
    expect(r.details?.counts).toEqual(["main=1/2"]);
    expect(contentReads.paths).toEqual([]);
  });

  it("carries the configured mode and the host's detection state", () => {
    const root = makeVault({ "a.md": "# A\n" });
    const v = cloudPlaceholdersViewFor(configFor(root, "download"), true, {
      detection: false,
      detect: flagging(),
      platform: "win32",
    });
    expect(v.mode).toBe("download");
    expect(v.detection).toBe(false);
    expect(v.platform).toBe("win32");
  });

  it("indexDoctorViews: the doctor command's one call carries all three index views", async () => {
    const root = makeVault({ "a.md": "# A\n" });
    const offline = await indexDoctorViews(configFor(root), 5_000, false);
    expect(offline.indexCoverage.probe).toBeUndefined();
    expect(offline.embeddingIntegrity.probe).toBeUndefined();
    expect(offline.cloudPlaceholders.probe).toBeUndefined();
    expect(offline.cloudPlaceholders.mode).toBe("skip");
    const probed = await indexDoctorViews(configFor(root), 5_000, true);
    // No cache.db in this temp dir: both store probes answer "nothing to check yet".
    expect(probed.indexCoverage.probe?.()).toEqual([]);
    expect(probed.embeddingIntegrity.probe?.()).toBeUndefined();
    expect(typeof probed.cloudPlaceholders.detection).toBe("boolean");
  });
});

describe("assembleDoctorReport: index.cloud-placeholders", () => {
  const profile: CapabilityProfile = {
    serverVersion: "test",
    runtime: { name: "bun", version: "1.4.4", nativeModule: false },
    obsidian: { registryPath: null, installed: false, vaults: [] },
    hardware: {
      platform: "darwin",
      arch: "arm64",
      cpuCount: 4,
      totalMemMb: 16000,
      hasGpu: false,
      gpus: [],
    },
  };
  const auth = { mode: "jwt" as const, tokenTtlSeconds: 86400, readOnly: false };

  it("is absent when the CLI supplies no view", async () => {
    const report = await assembleDoctorReport({ config: { auth }, profile });
    expect(report.checks["index.cloud-placeholders"]).toBeUndefined();
  });

  it("a detection-off warning does not fail the run", async () => {
    const report = await assembleDoctorReport({
      config: { auth, cloudPlaceholders: view({ detection: false, platform: "win32" }) },
      profile,
    });
    expect(report.checks["index.cloud-placeholders"]?.status).toBe("warning");
    expect(report.checks["index.cloud-placeholders"]?.category).toBe("retrieval");
    expect(report.overallStatus).not.toBe("fail");
  });
});
