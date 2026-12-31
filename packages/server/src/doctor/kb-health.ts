// audit.kbHealth (THE-722) — the read surface for a producer that had none.
//
// `plane/jobs/audit.ts` writes a kb_health report on every audit pass: 301 rows in production
// across ~40 hours, one roughly every 8 minutes (a dedupe bug, since fixed: a scheduled audit now
// completes at most once a day), none of them readable by anyone. Both liveness checks reported
// `audit_reports` as `live` — it has rows — which is precisely the blind spot check:table-readers
// exists to catch.
//
// THE FIX FOR AN ORPHANED PRODUCER IS TO BUILD THE READER. Deleting the writer would have been
// cheaper and would have destroyed the only vault-integrity signal the system collects: null
// embeddings (a chunk indexed but unsearchable) and duplicate chunk positions (an ingest bug that
// double-counts content). Those are exactly the faults nothing else in doctor looks for.
//
// Routing this through doctor rather than a new tool is deliberate: doctor already runs 6-hourly
// on a timer and every check id becomes `otc_doctor_check_status{check=...}` in Prometheus, so a
// report that was invisible becomes an alertable series without any new plumbing.
import type { Check, CheckStatus } from "./types";

/** Per-vault breakdown, mirroring audit.ts's VaultAuditCounts. */
export interface KbHealthVault {
  vault_id: string;
  null_embeddings: number;
  duplicate_chunk_positions: number;
}

export interface KbHealthProbe {
  /** Rows in audit_reports. Surfaced because the table has NO retention sweep — see the check. */
  totalReports: number;
  /** created_at of the newest report; undefined when the audit has never run. */
  latestAt?: number;
  now: number;
  hasIssues: boolean;
  summary: string;
  nullEmbeddings: number;
  duplicateChunkPositions: number;
  perVault: KbHealthVault[];
}

export interface KbHealthView {
  /** config.plane. The plane is opt-in and schedules the audit job: with it off no new report is
   *  expected, and with it on the interval bounds how old a healthy one gets. Required, so a
   *  caller cannot leave it out and warn about a job that is off on purpose. */
  plane: { enabled: boolean; intervalMinutes: number };
  probe?: () => KbHealthProbe;
}

/**
 * How many hours old a report gets before it counts as STALE. The audit's job key is the UTC day, so
 * at most one completes per day, at the first plane pass after midnight: a healthy report is up to a
 * day plus one interval old. The second interval allows one missed pass. (The original six hours was
 * measured while a dedupe bug re-ran the audit on every tick.)
 */
const staleAfterHours = (intervalMinutes: number) => 24 + (2 * intervalMinutes) / 60;

/** Only the schedule: `consolidate --once` runs the same audit whatever plane.enabled says. */
const AUDIT_OFF = "the scheduled audit is off (plane.enabled is false)";

/**
 * audit.kbHealth — is the vault's stored content actually intact, and is anything still checking?
 *
 * Two findings, deliberately separate because they have different fixes:
 *
 *   latest report has issues  -> WARNING naming the counts. Null embeddings mean chunks that are
 *                                indexed but unreachable by dense retrieval; duplicate positions
 *                                mean an ingest path counted the same content twice.
 *   reports stopped           -> WARNING. A clean report from three days ago reads exactly like a
 *                                healthy vault, which is how a dead checker stays unnoticed. The
 *                                staleness IS the finding, and it is about the JOB, not the vault.
 *                                Only while `plane.enabled` is true: switched off, no reports is
 *                                the expected state, and the summary says so with the report's age.
 *
 * Never fails: an integrity finding breaks no request in flight. What it breaks is the belief that
 * the index covers what you think it covers.
 */
export function kbHealthCheck(view: KbHealthView): Check {
  return {
    id: "audit.kbHealth",
    category: "retrieval",
    run: () => {
      if (!view.probe) {
        return {
          status: "ok" as CheckStatus,
          summary: "kb health (not probed): run `doctor --probe` to read the latest audit report",
          details: { kbHealth: "not probed" },
        };
      }
      const p = view.probe();
      if (p.totalReports === 0 || p.latestAt === undefined) {
        return {
          status: "ok" as CheckStatus,
          summary: view.plane.enabled
            ? "kb health: the audit job has not written a report yet"
            : `kb health: no audit report, ${AUDIT_OFF}`,
          details: { kbHealth: "never run" },
        };
      }

      const ageMs = p.now - p.latestAt;
      const ageH = (ageMs / 3_600_000).toFixed(1);
      const limitH = staleAfterHours(view.plane.intervalMinutes);
      const stale = view.plane.enabled && ageMs > limitH * 3_600_000;
      const age = `newest ${ageH}h old${view.plane.enabled ? "" : `; ${AUDIT_OFF}`}`;
      const details: Record<string, string | string[]> = {
        reports: String(p.totalReports),
        latestAgeHours: ageH,
        verdict: p.summary,
      };
      if (p.perVault.length > 0)
        details.perVault = p.perVault.map(
          (v) =>
            `${v.vault_id}: ${v.null_embeddings} null embed(s), ${v.duplicate_chunk_positions} duplicate position(s)`,
        );

      const issues: string[] = [];
      if (p.hasIssues)
        issues.push(
          `vault integrity: ${p.nullEmbeddings} chunk(s) with no embedding, ${p.duplicateChunkPositions} duplicate chunk position(s) — indexed content that dense retrieval cannot reach, and content counted twice`,
        );
      if (stale)
        issues.push(
          `the audit job appears to have stopped: newest report is ${ageH}h old, past the ${Number(limitH.toFixed(1))}h limit for this schedule (a day plus two plane.intervalMinutes). This is a finding about the CHECKER, not the content`,
        );

      if (issues.length === 0) {
        return {
          status: "ok" as CheckStatus,
          summary: `kb health: ${view.plane.enabled ? "clean" : "clean when last checked"} (${p.totalReports} report(s), ${age})`,
          details,
        };
      }
      return {
        status: "warning" as CheckStatus,
        summary: `kb health: ${p.hasIssues ? "issues found" : "clean"}${stale ? ", reports stalled" : ""} (${p.totalReports} report(s), ${age})`,
        details,
        issues,
        remediation:
          "Null embeddings: re-index the affected vault — those chunks exist in the store but no semantic query can reach them, so retrieval is silently incomplete rather than wrong. Duplicate chunk positions: an ingest path wrote the same position twice, which double-counts content in ranking. If instead the reports have STOPPED, the vault is not the problem — check that an inference gateway is configured (without one the plane schedules nothing) and that its job runner is alive (job_runs, THE-716). If plane.enabled was only just switched on, the next plane pass writes a new report. Note audit_reports has no retention sweep: it grows by up to a row a day.",
      };
    },
  };
}
