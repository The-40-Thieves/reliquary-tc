// Approval evidence: what a deployment can show about human approval per client. Two code-only
// rows join the confirmation telemetry in `event_log` (hitl-telemetry.ts), and one reader groups
// all of it by recorded client name. Nothing here is read by a gate.
//
//   event_type  `hitl_refused`      a gated call answered with the text refusal, no prompt offered
//               `hitl_review_link`  a review link prompt sent in place of the native form
//   status      `skipped` (the call did not proceed)
//   error_code  `<kind>:<route>:<caps>[:<client>]`, a telemetry code: kind is the refusal reason,
//               or `url` for a link prompt; caps is the era and the prompt modes declared
//   args_hash   the call's hash (a digest, never the arguments)
import { writeEvent } from "./audit";
import type { Database } from "./db/types";
import {
  type HitlRoute,
  type HitlSource,
  parseHitlDetail,
  sanitizeClientName,
} from "./hitl-telemetry";
import type { ApprovalUnavailable } from "./mcp/elicit-command";
import type { CallerContext } from "./mcp/registry/types";

/** Why no prompt was offered. `not_offered`: deliverable and declared, yet none was minted. */
export const APPROVAL_REFUSAL_REASONS = [
  "delivery_unsupported",
  "form_not_declared",
  "not_offered",
] as const;
export type ApprovalRefusalReason = (typeof APPROVAL_REFUSAL_REASONS)[number];

export const PROMPT_CAPS = [
  "legacy",
  "legacy+form",
  "legacy+url",
  "legacy+form+url",
  "modern",
  "modern+form",
  "modern+url",
  "modern+form+url",
] as const;
export type PromptCaps = (typeof PROMPT_CAPS)[number];

const REFUSED = "hitl_refused";
const REVIEW_LINK = "hitl_review_link";
const LINK_KIND = "url";
const ROUTES: readonly string[] = ["direct", "facade", "domain"];
const UNKNOWN_CLIENT = "(unknown)";

/** The protocol era and the prompt modes one request declared, as one closed code. */
export function promptCaps(modern: boolean, form: boolean, url: boolean | undefined): PromptCaps {
  const code = `${modern ? "modern" : "legacy"}${form ? "+form" : ""}${url ? "+url" : ""}`;
  return code as PromptCaps;
}

type EvidenceCtx = Pick<CallerContext, "db" | "vaultId" | "caller" | "clientInfo" | "hitlRoute">;
type GateError = { details?: unknown };
type Clock = typeof Date.now;

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** Fail-open like every audit write. Filed under the tool and vault the gate itself named. */
function writeEvidence(
  ctx: EvidenceCtx,
  tool: string,
  error: GateError,
  row: { type: string; kind: string; caps: PromptCaps },
  now: Clock,
): void {
  const details = (error.details ?? {}) as { args_hash?: unknown; tool?: unknown; vault?: unknown };
  const client = sanitizeClientName(ctx.clientInfo?.name);
  const code = `${row.kind}:${ctx.hitlRoute ?? "direct"}:${row.caps}`;
  try {
    writeEvent(ctx.db, {
      ts: now(),
      vault_id: text(details.vault) ?? ctx.vaultId,
      tool_name: text(details.tool) ?? tool,
      caller: ctx.caller,
      status: "skipped",
      error_code: client === undefined ? code : `${code}:${client}`,
      args_hash: text(details.args_hash) ?? null,
      event_type: row.type,
    });
  } catch {
    /* audit stays fail-open */
  }
}

/** Records that a gated call got the text refusal with no prompt offered, and why. */
export function recordApprovalRefusal(
  ctx: EvidenceCtx,
  tool: string,
  error: GateError,
  reason: ApprovalRefusalReason,
  caps: PromptCaps,
  now: Clock = Date.now,
): void {
  writeEvidence(ctx, tool, error, { type: REFUSED, kind: reason, caps }, now);
}

/** Records that a review link prompt was sent. The prompt's answer is never recorded or read. */
export function recordReviewLinkPrompt(
  ctx: EvidenceCtx,
  tool: string,
  error: GateError,
  caps: PromptCaps,
  now: Clock = Date.now,
): void {
  writeEvidence(ctx, tool, error, { type: REVIEW_LINK, kind: LINK_KIND, caps }, now);
}

/** What one request declared and why no prompt can reach it, fixed before dispatch. */
export interface RequestEvidence {
  caps: PromptCaps;
  unavailable: ApprovalUnavailable | undefined;
}

/** Records a text refusal that follows no answer. A decline or cancel has its own answer row. */
export function noteApprovalRefusal(
  ctx: EvidenceCtx,
  tool: string,
  error: GateError,
  seen: RequestEvidence & { answered: boolean },
): void {
  if (seen.answered) return;
  recordApprovalRefusal(ctx, tool, error, seen.unavailable ?? "not_offered", seen.caps);
}

/** Records what the review link path answered with, and returns that answer unchanged. */
export function withLinkEvidence<T extends { isError?: boolean }>(
  ctx: EvidenceCtx,
  tool: string,
  error: GateError,
  answer: T,
  seen: RequestEvidence,
): T {
  if (answer.isError === true) noteApprovalRefusal(ctx, tool, error, { ...seen, answered: false });
  else recordReviewLinkPrompt(ctx, tool, error, seen.caps);
  return answer;
}

export interface EvidenceDetail {
  kind: ApprovalRefusalReason | typeof LINK_KIND;
  route: HitlRoute;
  caps: PromptCaps;
  client?: string;
}

export function parseEvidenceDetail(code: string | null): EvidenceDetail | null {
  const [kind = "", route = "", caps = "", client] = (code ?? "").split(":");
  const known =
    kind === LINK_KIND || (APPROVAL_REFUSAL_REASONS as readonly string[]).includes(kind);
  if (!known || !ROUTES.includes(route)) return null;
  if (!(PROMPT_CAPS as readonly string[]).includes(caps)) return null;
  return {
    kind: kind as EvidenceDetail["kind"],
    route: route as HitlRoute,
    caps: caps as PromptCaps,
    ...(client ? { client } : {}),
  };
}

/** One client's evidence over the window. Names are the sanitized ones the rows carry. */
export interface ClientEvidence {
  client: string;
  /** Answers to a native prompt (form or echoed request state). Token accepts are not here. */
  accept: number;
  decline: number;
  cancel: number;
  /** Native answers per source, sorted by source. */
  sources: Array<[Exclude<HitlSource, "token">, number]>;
  /** Accepts that redeemed an operator-minted token: no prompt was shown to this client. */
  tokenAccept: number;
  offered: number;
  refused: number;
  /** Refusals per reason, sorted by reason. */
  reasons: Array<[ApprovalRefusalReason, number]>;
  /** Era and prompt modes seen on this client's refusals and link prompts, sorted. */
  caps: PromptCaps[];
  reviewLinks: number;
  lastAt: number;
}

interface Tally {
  row: ClientEvidence;
  sources: Map<string, number>;
  reasons: Map<string, number>;
  caps: Set<PromptCaps>;
}

interface EvidenceRow {
  event_type: string;
  error_code: string | null;
  n: number;
  last: number;
}

const bump = (map: Map<string, number>, key: string, n: number): void => {
  map.set(key, (map.get(key) ?? 0) + n);
};

function newTally(client: string): Tally {
  const row: ClientEvidence = {
    client,
    accept: 0,
    decline: 0,
    cancel: 0,
    sources: [],
    tokenAccept: 0,
    offered: 0,
    refused: 0,
    reasons: [],
    caps: [],
    reviewLinks: 0,
    lastAt: 0,
  };
  return { row, sources: new Map(), reasons: new Map(), caps: new Set() };
}

function addAnswer(t: Tally, outcome: string, source: HitlSource, n: number): void {
  if (outcome === "offered") t.row.offered += n;
  else if (source === "token") t.row.tokenAccept += outcome === "accept" ? n : 0;
  else {
    if (outcome === "accept") t.row.accept += n;
    else if (outcome === "decline") t.row.decline += n;
    else t.row.cancel += n;
    bump(t.sources, source, n);
  }
}

function addEvidence(t: Tally, detail: EvidenceDetail, n: number): void {
  t.caps.add(detail.caps);
  if (detail.kind === LINK_KIND) t.row.reviewLinks += n;
  else {
    t.row.refused += n;
    bump(t.reasons, detail.kind, n);
  }
}

/** Code-unit order, the order a bare `sort()` gives strings, so output does not depend on locale. */
function byCodeUnit(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

const sorted = <K extends string>(map: Map<string, number>): Array<[K, number]> =>
  [...map.entries()].sort(([a], [b]) => byCodeUnit(a, b)) as Array<[K, number]>;

function finish(t: Tally): ClientEvidence {
  return {
    ...t.row,
    sources: sorted(t.sources),
    reasons: sorted(t.reasons),
    caps: [...t.caps].sort(byCodeUnit),
  };
}

/** Folds one grouped row into its client's tally. A row whose code does not parse is skipped. */
function fold(tallyOf: (client: string | undefined) => Tally, r: EvidenceRow): void {
  if (r.event_type === REFUSED || r.event_type === REVIEW_LINK) {
    const detail = parseEvidenceDetail(r.error_code);
    const matches =
      detail !== null && (detail.kind === LINK_KIND) === (r.event_type === REVIEW_LINK);
    if (!matches) return;
    const t = tallyOf(detail.client);
    addEvidence(t, detail, r.n);
    t.row.lastAt = Math.max(t.row.lastAt, r.last);
    return;
  }
  const detail = parseHitlDetail(r.error_code);
  if (detail === null) return;
  const t = tallyOf(detail.client);
  addAnswer(t, r.event_type.slice("hitl_".length), detail.source, r.n);
  t.row.lastAt = Math.max(t.row.lastAt, r.last);
}

/**
 * Per-client approval evidence since `sinceMs`, sorted by client name. Content-free by
 * construction: it reads only event types, telemetry codes, counts and times.
 */
export function readApprovalEvidence(db: Database, opts: { sinceMs: number }): ClientEvidence[] {
  const found = db
    .prepare(
      `SELECT event_type, error_code, COUNT(*) AS n, MAX(ts) AS last FROM event_log
       WHERE event_type IN ('hitl_accept','hitl_decline','hitl_cancel','hitl_offered',
                            'hitl_refused','hitl_review_link') AND ts >= ?
       GROUP BY event_type, error_code`,
    )
    .all(opts.sinceMs) as EvidenceRow[];
  const byClient = new Map<string, Tally>();
  const tallyOf = (client: string | undefined): Tally => {
    const name = client ?? UNKNOWN_CLIENT;
    const existing = byClient.get(name);
    if (existing) return existing;
    const created = newTally(name);
    byClient.set(name, created);
    return created;
  };
  for (const r of found) fold(tallyOf, r);
  return [...byClient.values()].map(finish).sort((a, b) => (a.client < b.client ? -1 : 1));
}
