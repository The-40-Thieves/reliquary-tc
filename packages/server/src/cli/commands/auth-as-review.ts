// `reliquary-tc auth as review audit|status`: read-only reports for the operator's shell, with the
// same boundary as the other `auth as` commands (filesystem access to the cache directory). They
// print ids, event names, times and switch states; never note text, a token or a credential.
// Neither can approve, decline, execute or prepare a review.
import { enabledAs } from "../../auth/as-metadata";
import { listReviewerDesignations } from "../../auth/as-reviewer-designations";
import { openOauthDbReadOnly } from "../../auth/oauth-db";
import { listReviewHistories, type ReviewHistoryPage } from "../../auth/review-audit-read";
import type { Database } from "../../db/types";
import { reviewPageOf } from "../../mcp/review-notice";
import { reviewSwitchReport } from "../../runtime/managed-review-status";
import { CliError } from "../cli-error";
import { type Cmd, resolveOrUsageExit } from "../shared";

type Config = ReturnType<typeof resolveOrUsageExit>;
const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };
const iso = (ms: number): string => new Date(ms).toISOString();

/** `7d`, `12h`, `30m` back from now, or a date. */
function sinceMs(raw: string | undefined, now: number): number | undefined {
  if (raw === undefined) return undefined;
  const span = /^(\d{1,6})([mhd])$/.exec(raw);
  const at = span ? now - Number(span[1]) * (UNITS[span[2] as string] as number) : Date.parse(raw);
  if (!Number.isFinite(at))
    throw new CliError(`--since takes a duration (7d, 12h, 30m) or a date, got: ${raw}`);
  return Math.max(0, at);
}

/** Runs `read` on a read-only connection when a store exists; a report never creates or migrates it. */
async function readStore<T>(cfg: Config, read: (db: Database) => T): Promise<T | undefined> {
  const db = await openOauthDbReadOnly(cfg);
  if (!db) return undefined;
  try {
    return read(db);
  } catch (error) {
    // A store older than the review tables has no history and no designations to report.
    if (/no such table/i.test(error instanceof Error ? error.message : "")) return undefined;
    throw error;
  } finally {
    db.close?.();
  }
}

async function audit(cmd: Cmd<"auth">, cfg: Config): Promise<void> {
  if (!enabledAs(cfg.auth)) throw new CliError("auth.as is not enabled");
  const since = sinceMs(cmd.since, Date.now());
  const filter = { ...(since !== undefined ? { since } : {}), limit: cmd.limit ?? 200 };
  const empty: ReviewHistoryPage = { total: 0, shown: 0, histories: [] };
  const page = (await readStore(cfg, (db) => listReviewHistories(db, filter))) ?? empty;
  if (cmd.json) {
    process.stdout.write(`${JSON.stringify(page, null, 2)}\n`);
    return;
  }
  const rows = page.histories.map((h) =>
    [
      h.auditId,
      h.designationId,
      iso(h.requestedAt),
      h.latestEvent,
      iso(h.latestAt),
      String(h.events.length),
      h.attention ?? "-",
    ].join("\t"),
  );
  const head = "audit_id\tdesignation\trequested\tlatest_event\tlatest_at\tevents\tattention";
  const more = page.total > page.shown ? [`(${page.shown} of ${page.total} shown)`] : [];
  process.stdout.write(`${[head, ...rows, ...more].join("\n")}\n`);
}

async function status(cmd: Cmd<"auth">, cfg: Config): Promise<void> {
  const switches = reviewSwitchReport(cfg, process.env.RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT);
  const as = enabledAs(cfg.auth);
  const active = as
    ? await readStore(cfg, (db) => listReviewerDesignations(db, false).map((d) => d.vault))
    : undefined;
  const report = {
    deploymentMarker: switches.deploymentMarker,
    rootKey: switches.rootKey,
    authorizationServer: as !== undefined,
    httpTransport: cfg.transports.http.enabled,
    issuer: as?.issuer ?? null,
    reviewPage: (as?.issuer ? reviewPageOf(as.issuer) : undefined) ?? null,
    vaults: switches.vaults.map((vault) => ({
      ...vault,
      activeDesignations: active ? active.filter((id) => id === vault.id).length : null,
    })),
  };
  if (cmd.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  const lines = [
    `deployment marker (this process)\t${report.deploymentMarker ? "set" : "not set"}`,
    `managedReview.enabled\t${report.rootKey}`,
    `auth.as\t${report.authorizationServer ? "enabled" : "not enabled"}`,
    `http transport\t${report.httpTransport ? "on" : "off"}`,
    `issuer\t${report.issuer ?? "-"}`,
    `review page\t${report.reviewPage ?? "-"}`,
    "vault\tvault key\tmanaged review\tactive designations",
    ...report.vaults.map(
      (v) =>
        `${v.id}\t${v.vaultKey}\t${v.managedReview ? "on" : "off"}\t${v.activeDesignations ?? "-"}`,
    ),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

export async function runAuthAsReview(cmd: Cmd<"auth">): Promise<void> {
  const cfg = resolveOrUsageExit(cmd.configPath);
  return cmd.sub === "as-review-audit" ? audit(cmd, cfg) : status(cmd, cfg);
}
