// hitl.approval-evidence: per client, what evidence this deployment holds that human approval
// works. Which clients answered a native confirmation, which were refused and why, and, when
// managed review is configured, the review audit as counts by event.
//
// A REPORT for the operator's terminal: it approves nothing, feeds no gate, and prints only
// recorded client names, counts, closed codes and times. WARNING only when a store is unreadable.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { oauthDbPath } from "../auth/oauth-db";
import { openDatabase } from "../db/open";
import type { Database } from "../db/types";
import { type ClientEvidence, readApprovalEvidence } from "../hitl-evidence";
import { managedReviewKeysOn } from "../runtime/managed-review-enabled";
import type { Check, CheckResult } from "./types";

/** The recent window doctor reads (cache.db rows are also bounded by `eventLogDays`). */
export const APPROVAL_EVIDENCE_WINDOW_DAYS = 7;
const MAX_CLIENT_LINES = 20;
const DAY_MS = 86_400_000;

/** The review audit's events in lifecycle order. */
const REVIEW_EVENTS = [
  "requested",
  "approved",
  "declined",
  "cancelled",
  "expired",
  "invalidated",
  "execution_started",
  "execution_completed",
  "execution_failed",
  "execution_uncertain",
] as const;

export interface ReviewAuditCounts {
  /** Events in the window, in lifecycle order; an event with none is left out. */
  events: Array<[string, number]>;
  lastAt?: number;
  /** Set when the review audit could not be read. */
  error?: string;
}

export interface ApprovalEvidenceProbe {
  clients: ClientEvidence[];
  /** Present only when managed review is configured for at least one vault. */
  review?: ReviewAuditCounts;
  /** Set when event_log could not be read: a warning, never "no evidence". */
  error?: string;
}

export interface ApprovalEvidenceView {
  windowDays: number;
  /** Vaults with both managed review config keys on. The deployment marker is not doctor's to see. */
  reviewVaults: number;
  /** Probe-only: it opens cache.db and, with managed review configured, oauth.db, read-only. */
  probe?: () => ApprovalEvidenceProbe;
}

type Details = Record<string, string | string[]>;
type Opened = Awaited<ReturnType<typeof openDatabase>>;

const iso = (ms: number): string => new Date(ms).toISOString();
const pairs = (list: Array<[string, number]>): string =>
  list.map(([key, n]) => `${key}=${n}`).join(" ");

function clientLine(c: ClientEvidence): string {
  const via = c.sources.length === 0 ? "" : ` (${pairs(c.sources)})`;
  const why = c.reasons.length === 0 ? "" : ` (${pairs(c.reasons)})`;
  const declared = c.caps.length === 0 ? "" : ` declared=${c.caps.join(",")}`;
  return [
    `native accept=${c.accept} decline=${c.decline} cancel=${c.cancel}${via}`,
    `token accept=${c.tokenAccept}`,
    `offered=${c.offered}`,
    `refused=${c.refused}${why}${declared}`,
    `review link prompts=${c.reviewLinks}`,
    `last=${iso(c.lastAt)}`,
  ].join(" | ");
}

function clientEntries(clients: ClientEvidence[]): Array<[string, string]> {
  const lines = clients
    .slice(0, MAX_CLIENT_LINES)
    .map((c): [string, string] => [`client.${c.client}`, clientLine(c)]);
  const omitted = clients.length - MAX_CLIENT_LINES;
  return omitted > 0 ? [...lines, ["omittedClients", String(omitted)]] : lines;
}

function reviewEntries(
  view: ApprovalEvidenceView,
  review?: ReviewAuditCounts,
): Array<[string, string]> {
  if (view.reviewVaults === 0) return [["managedReview", "off"]];
  const on: [string, string] = [
    "managedReview",
    `config keys on for ${view.reviewVaults} vault(s)`,
  ];
  if (review === undefined) return [on];
  if (review.error !== undefined) return [on, ["review", "unreadable"]];
  const counts = review.events.map(([event, n]): [string, string] => [`review.${event}`, `${n}`]);
  const last: Array<[string, string]> =
    review.lastAt === undefined ? [] : [["review.last", iso(review.lastAt)]];
  return [on, ...counts, ...last];
}

function summaryOf(window: string, probed: ApprovalEvidenceProbe): string {
  const native = probed.clients.filter((c) => c.accept + c.decline + c.cancel > 0).length;
  const refusedOnly = probed.clients.filter(
    (c) => c.refused > 0 && c.accept + c.decline + c.cancel === 0,
  ).length;
  const head =
    probed.clients.length === 0
      ? `no approval evidence recorded in the last ${window}`
      : `approval evidence for ${probed.clients.length} client(s) in the last ${window}: ` +
        `${native} completed a native confirmation, ${refusedOnly} refused only`;
  const audited = (probed.review?.events ?? []).reduce((sum, [, n]) => sum + n, 0);
  return audited === 0 ? head : `${head}; review audit holds ${audited} event(s)`;
}

function report(view: ApprovalEvidenceView, probed: ApprovalEvidenceProbe): CheckResult {
  const window = `${view.windowDays}d`;
  if (probed.error !== undefined) {
    return {
      status: "warning",
      summary: `approval evidence could not be read: ${probed.error}`,
      details: { approvalEvidence: "unreadable" },
    };
  }
  const details: Details = Object.fromEntries([
    ["window", window],
    ["clients", String(probed.clients.length)],
    ...clientEntries(probed.clients),
    ...reviewEntries(view, probed.review),
  ]);
  const summary = summaryOf(window, probed);
  const reviewError = probed.review?.error;
  if (reviewError === undefined) return { status: "ok", summary, details };
  return {
    status: "warning",
    summary: `${summary}; the review audit could not be read`,
    details,
    issues: [`review audit: ${reviewError}`],
    remediation:
      "Run doctor where the deployment's cache directory is readable. This report is read-only " +
      "and never changes a confirmation requirement or a review.",
  };
}

export function approvalEvidenceCheck(view: ApprovalEvidenceView): Check {
  return {
    id: "hitl.approval-evidence",
    category: "security",
    run: (): CheckResult => {
      if (view.probe) return report(view, view.probe());
      return {
        status: "ok",
        summary: "approval evidence (not probed): run `doctor --probe` to read it per client",
        details: { approvalEvidence: "not probed" },
      };
    },
  };
}

/** Counts by event since `sinceMs`. Reads the event and time columns only: no ids. */
export function readReviewAuditCounts(db: Database, sinceMs: number): ReviewAuditCounts {
  const found = db
    .prepare(
      "SELECT event, COUNT(*) AS n, MAX(at) AS last FROM review_audit WHERE at >= ? GROUP BY event",
    )
    .all(sinceMs) as Array<{ event: string; n: number; last: number }>;
  const counted = new Map(found.map((row) => [row.event, row.n]));
  const events = REVIEW_EVENTS.flatMap((event): Array<[string, number]> => {
    const n = counted.get(event);
    return n === undefined ? [] : [[event, n]];
  });
  if (found.length === 0) return { events };
  return { events, lastAt: Math.max(...found.map((row) => row.last)) };
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Opens `path` read-only, reads, and always closes. A missing file reads as `missing`. */
async function readStore<T>(
  path: string,
  busyTimeoutMs: number,
  missing: T,
  read: (db: Opened) => T,
): Promise<T> {
  if (!existsSync(path)) return missing;
  let db: Opened | undefined;
  try {
    db = await openDatabase(path, busyTimeoutMs, { readonly: true });
    return read(db);
  } finally {
    try {
      db?.close?.();
    } catch {
      // best-effort close: the outcome is already decided
    }
  }
}

/** The `doctor --probe` reader. Never throws; an unreadable store reports its `error`. */
export async function probeApprovalEvidence(
  cacheDir: string,
  busyTimeoutMs: number,
  opts: { windowDays: number; review: boolean; now?: number },
): Promise<ApprovalEvidenceProbe> {
  const sinceMs = (opts.now ?? Date.now()) - opts.windowDays * DAY_MS;
  const clients = await readStore(
    join(cacheDir, "cache.db"),
    busyTimeoutMs,
    { clients: [] as ClientEvidence[] },
    (db) => ({ clients: readApprovalEvidence(db, { sinceMs }) }),
  ).catch((e: unknown) => ({ clients: [], error: message(e) }));
  if (!opts.review) return clients;
  const none: ReviewAuditCounts = { events: [] };
  const review = await readStore(oauthDbPath(cacheDir), busyTimeoutMs, none, (db) =>
    readReviewAuditCounts(db, sinceMs),
  ).catch((e: unknown): ReviewAuditCounts => ({ events: [], error: message(e) }));
  return { ...clients, review };
}

type EvidenceConfig = Pick<ServerConfig, "cacheDir" | "managedReview" | "vaults">;

/** The doctor view. A static run carries no probe and opens nothing. */
export async function approvalEvidenceView(
  config: EvidenceConfig,
  busyTimeoutMs: number,
  probe: boolean | undefined,
): Promise<ApprovalEvidenceView> {
  const windowDays = APPROVAL_EVIDENCE_WINDOW_DAYS;
  const reviewVaults = config.vaults.filter((vault) =>
    managedReviewKeysOn(config as ServerConfig, vault.id),
  ).length;
  if (!probe) return { windowDays, reviewVaults };
  const probed = await probeApprovalEvidence(config.cacheDir, busyTimeoutMs, {
    windowDays,
    review: reviewVaults > 0,
  });
  return { windowDays, reviewVaults, probe: () => probed };
}
