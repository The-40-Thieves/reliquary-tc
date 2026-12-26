// The background plane (weekly synthesis, audit, contradiction judging) is opt-in: with
// `plane.enabled` false nothing schedules those jobs. Doctor still called their tables ENABLED and
// their audit reports "stalled", so a deployment that had only left the default alone read as
// broken. Driven through `run_doctor` over a real migrated store, so the config wiring is covered
// along with the two checks.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { run_doctor } from "../src/cli/commands/doctor";
import { openDatabase } from "../src/db/open";
import { provisionCacheDb } from "../src/db/provision";
import type { CheckResult } from "../src/doctor/types";
import { makeTempDir, rmTemp, stubHomedir } from "./tmp";

const DAY_MS = 24 * 60 * 60 * 1000;

let root: string;
let restoreHome: () => void;

beforeEach(() => {
  root = makeTempDir("rtc-doctor-plane-");
  restoreHome = stubHomedir(join(root, "home"));
});

afterEach(() => {
  restoreHome();
  rmTemp(root);
  vi.restoreAllMocks();
});

/** A migrated cache whose newest audit report is 100 days old. */
async function seedStore(cacheDir: string, nullEmbeddings: number): Promise<void> {
  mkdirSync(cacheDir, { recursive: true });
  const db = await openDatabase(join(cacheDir, "cache.db"), 5000);
  try {
    provisionCacheDb(db);
    db.prepare(
      "INSERT INTO audit_reports (report_type, created_at, has_issues, summary, report) VALUES (?, ?, ?, ?, ?)",
    ).run(
      "kb_health",
      Date.now() - 100 * DAY_MS,
      nullEmbeddings > 0 ? 1 : 0,
      nullEmbeddings > 0 ? `${nullEmbeddings} null embeds` : "All checks clean.",
      JSON.stringify({ vault_null_embeddings: nullEmbeddings, duplicate_chunk_positions: 0 }),
    );
  } finally {
    db.close?.();
  }
}

async function doctor(
  plane: { enabled: boolean } | undefined,
  nullEmbeddings = 0,
): Promise<(id: string) => CheckResult> {
  const vault = join(root, "vault");
  mkdirSync(vault, { recursive: true });
  writeFileSync(join(vault, "a.md"), "hello");
  const cacheDir = join(root, "cache");
  await seedStore(cacheDir, nullEmbeddings);
  const configPath = join(root, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      cacheDir,
      vaults: [{ id: "main", path: vault }],
      embeddings: { enabled: false },
      ...(plane ? { plane } : {}),
    }),
  );
  let out = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  // Doctor exits 1 on an overall "fail"; only the individual checks are asserted here.
  vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  await run_doctor({ kind: "doctor", configPath, json: true, probe: true });
  const report = JSON.parse(out) as { checks: Record<string, CheckResult> };
  return (id) => {
    const found = report.checks[id];
    if (!found) throw new Error(`no ${id} check in the report`);
    return found;
  };
}

const list = (v: unknown): string => (Array.isArray(v) ? v.join("\n") : String(v ?? ""));

describe("doctor with the background plane switched off", () => {
  for (const [name, plane] of [
    ["left at its default", undefined],
    ["set to false", { enabled: false }],
  ] as const) {
    it(`lists the plane's tables as off, not silent (${name})`, async () => {
      const liveness = (await doctor(plane))("derived.liveness");
      expect(list(liveness.details?.off)).toMatch(/^contradictions$/m);
      expect(list(liveness.details?.off)).toMatch(/^syntheses$/m);
      expect(list(liveness.details?.silent)).not.toMatch(/contradictions|syntheses/);
      expect(list(liveness.issues)).not.toMatch(/contradictions|syntheses/);
    });
  }

  it("does not call old audit reports stalled, and says the audit is off", async () => {
    const health = (await doctor(undefined))("audit.kbHealth");
    expect(health.status).toBe("ok");
    expect(health.issues).toBeUndefined();
    expect(health.summary).not.toContain("stalled");
    expect(health.summary).toContain("plane.enabled");
    // A 100-day-old "clean" must not read as a current one.
    expect(health.summary).toMatch(/240\d\.\dh old/);
  });

  it("still warns about damage the last report found", async () => {
    const health = (await doctor(undefined, 3))("audit.kbHealth");
    expect(health.status).toBe("warning");
    expect(list(health.issues)).toContain("3 chunk(s) with no embedding");
    expect(list(health.issues)).not.toContain("stopped");
  });
});

describe("doctor with the background plane switched on", () => {
  it("still warns when its tables were never written and its audit stopped", async () => {
    const check = await doctor({ enabled: true });
    const liveness = check("derived.liveness");
    expect(liveness.status).toBe("warning");
    expect(list(liveness.issues)).toContain("contradictions: writer is ENABLED");
    expect(list(liveness.issues)).toContain("syntheses: writer is ENABLED");
    const health = check("audit.kbHealth");
    expect(health.status).toBe("warning");
    expect(list(health.issues)).toContain("stopped");
  });
});
