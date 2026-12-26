// audit.kbHealth (THE-722) — the read surface for a producer that had none.
//
// `plane/jobs/audit.ts` has written a kb_health report on every audit pass since it shipped: 301
// rows in production across ~40 hours, one roughly every 8 minutes (a dedupe bug, since fixed: a
// scheduled audit now completes at most once a day). Nothing read them. Both
// liveness checks reported the table `live` because it has rows, which is exactly the blind spot
// check:table-readers was added to catch — and the fix for an orphaned producer is to BUILD THE
// READER, not to stop writing. Deleting the writer would have destroyed the only vault-integrity
// signal the system collects.
//
// Two findings are surfaced here, and they need different verdicts:
//   * the report says there ARE issues        -> warning, with the counts
//   * the reports STOPPED                     -> warning, because a clean-but-stale report reads
//                                                identically to a healthy vault otherwise
import { describe, expect, it } from "vitest";
import { type KbHealthProbe, kbHealthCheck } from "../src/doctor/kb-health";

const ctx = { serverVersion: "test" };
const HOUR = 60 * 60 * 1000;
const run = (p?: KbHealthProbe, enabled = true, intervalMinutes = 240) =>
  kbHealthCheck({ plane: { enabled, intervalMinutes }, ...(p ? { probe: () => p } : {}) }).run(ctx);
const NOW = 1_700_000_000_000;

const probe = (over: Partial<KbHealthProbe>): KbHealthProbe => ({
  totalReports: 301,
  latestAt: NOW - 5 * 60_000,
  now: NOW,
  hasIssues: false,
  summary: "All checks clean.",
  nullEmbeddings: 0,
  duplicateChunkPositions: 0,
  perVault: [],
  ...over,
});

describe("audit.kbHealth", () => {
  it("is ok and says so when not probed", async () => {
    const r = await run();
    expect(r.status).toBe("ok");
    expect(r.details?.kbHealth).toBe("not probed");
  });

  it("is ok when the audit has never run — an absent report is not a vault fault", async () => {
    const r = await run(probe({ totalReports: 0, latestAt: undefined }));
    expect(r.status).toBe("ok");
    expect(r.details?.kbHealth).toBe("never run");
    expect(r.issues).toBeUndefined();
  });

  it("is ok on a fresh clean report, and SURFACES it — the whole point of the ticket", async () => {
    const r = await run(probe({}));
    expect(r.status).toBe("ok");
    // 301 reports existed and no operator could see one. The count and the verdict must both be
    // visible even when everything is fine, or this is just another silent table.
    expect(r.details?.reports).toBe("301");
    expect(r.summary).toContain("clean");
  });

  it("WARNS when the latest report has issues, and names the counts", async () => {
    const r = await run(
      probe({
        hasIssues: true,
        summary: "3 null embeds; 2 duplicate positions",
        nullEmbeddings: 3,
        duplicateChunkPositions: 2,
        perVault: [{ vault_id: "main", null_embeddings: 3, duplicate_chunk_positions: 2 }],
      }),
    );
    expect(r.status).toBe("warning");
    expect(r.issues?.join(" ")).toContain("3");
    expect(r.details?.perVault).toEqual(["main: 3 null embed(s), 2 duplicate position(s)"]);
    expect(r.remediation).toBeTruthy();
  });

  // A clean report from 3 days ago is indistinguishable from a healthy vault unless staleness is
  // its own finding. By default the job writes once a day, so days of silence means it stopped.
  it("WARNS when reports have stopped, even though the last one was clean", async () => {
    const r = await run(probe({ latestAt: NOW - 72 * HOUR }));
    expect(r.status).toBe("warning");
    expect(r.issues?.join(" ")).toMatch(/stopped|stale/i);
    // Not reported as a vault-integrity problem — the vault was fine when last measured.
    expect(r.issues?.join(" ")).not.toContain("null embed");
  });

  // One audit completes per UTC day, at the first pass after midnight, so a healthy report is
  // regularly up to a day plus one interval old. A 6-hour limit called that "stalled" most of the
  // day, on every deployment that had the plane switched on.
  it("does not call a report stalled within its daily cadence", async () => {
    for (const hours of [7, 24, 28]) {
      const r = await run(probe({ latestAt: NOW - hours * HOUR }));
      expect(r.status, `${hours}h`).toBe("ok");
    }
  });

  it("allows for a configured interval longer than a day", async () => {
    const weekly = 7 * 24 * 60;
    expect((await run(probe({ latestAt: NOW - 8 * 24 * HOUR }), true, weekly)).status).toBe("ok");
    expect((await run(probe({ latestAt: NOW - 30 * 24 * HOUR }), true, weekly)).status).toBe(
      "warning",
    );
  });

  // "Normally once a day" is false for a longer interval, so the warning states the limit it used.
  it("names the age limit for the configured schedule, not a daily one", async () => {
    const byDefault = await run(probe({ latestAt: NOW - 72 * HOUR }));
    expect(byDefault.issues?.join(" ")).toContain("32h limit");
    const weekly = await run(probe({ latestAt: NOW - 30 * 24 * HOUR }), true, 7 * 24 * 60);
    expect(weekly.issues?.join(" ")).toContain("360h limit");
    expect(weekly.issues?.join(" ")).not.toContain("once a day");
  });

  it("prefers the ISSUE verdict when the report is both stale and dirty", async () => {
    const r = await run(probe({ latestAt: NOW - 72 * HOUR, hasIssues: true, nullEmbeddings: 7 }));
    expect(r.status).toBe("warning");
    const joined = r.issues?.join(" ") ?? "";
    expect(joined).toContain("7");
    expect(joined).toMatch(/stopped|stale/i);
    // The last report found damage, so nothing here may call the vault clean.
    expect(joined).not.toContain("clean");
  });

  it("says the audit is off, not merely that it has not run yet, when the plane is off", async () => {
    const r = await run(probe({ totalReports: 0, latestAt: undefined }), false);
    expect(r.status).toBe("ok");
    expect(r.summary).toContain("plane.enabled is false");
  });

  // `consolidate --once` runs the audit with the plane off, so only the SCHEDULE is known to be off.
  it("says the scheduled audit is off, because consolidate --once can still run one", async () => {
    const r = await run(probe({ latestAt: NOW - 5 * HOUR }), false);
    expect(r.status).toBe("ok");
    expect(r.summary).toContain("the scheduled audit is off");
    expect(r.details?.latestAgeHours).toBe("5.0");
  });

  it("reports the row count so unbounded growth is visible — the table is not pruned", async () => {
    const r = await run(probe({ totalReports: 50_000 }));
    expect(r.details?.reports).toBe("50000");
  });

  it("never returns fail — a vault-integrity finding breaks no request in flight", async () => {
    const r = await run(probe({ hasIssues: true, nullEmbeddings: 99 }));
    expect(r.status).toBe("warning");
    expect(r.status).not.toBe("fail");
  });
});
