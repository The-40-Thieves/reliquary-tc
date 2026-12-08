// Read-only view of the review audit for the operator's shell. An audit row is history, never an
// approval: nothing here writes, and nothing read here may be turned into a decision.
import type { Database } from "../db/types";

const OPEN_EVENTS = new Set(["requested", "approved", "execution_started"]);

export interface ReviewHistory {
  auditId: string;
  designationId: string;
  requestedAt: number;
  latestEvent: string;
  latestAt: number;
  /** `unfinished`: no closing event yet. `uncertain`: the write did not record its result. */
  attention: "unfinished" | "uncertain" | null;
  events: Array<{ event: string; at: number }>;
}

export interface ReviewHistoryPage {
  /** Histories matching the filter, before the limit. */
  total: number;
  shown: number;
  histories: ReviewHistory[];
}

function attentionOf(event: string): ReviewHistory["attention"] {
  if (event === "execution_uncertain") return "uncertain";
  return OPEN_EVENTS.has(event) ? "unfinished" : null;
}

/** The latest event of each named history, in one query. An unknown id is absent from the map. */
export function latestReviewEvents(
  db: Database,
  auditIds: readonly string[],
): Map<string, { event: string; at: number }> {
  const rows = db
    .prepare(
      `SELECT a.audit_id AS auditId, a.event, a.at FROM review_audit a
       JOIN (SELECT MAX(id) AS last FROM review_audit
             WHERE audit_id IN (SELECT value FROM json_each(?)) GROUP BY audit_id) h
         ON a.id = h.last`,
    )
    .all(JSON.stringify(auditIds)) as Array<{ auditId: string; event: string; at: number }>;
  return new Map(rows.map(({ auditId, event, at }) => [auditId, { event, at }]));
}

/** Histories whose latest event is at or after `since`, oldest first; the newest `limit` are kept. */
export function listReviewHistories(
  db: Database,
  filter: { since?: number; limit: number },
): ReviewHistoryPage {
  const rows = db
    .prepare(
      `SELECT a.audit_id AS auditId, a.designation_id AS designationId, a.event, a.at
       FROM review_audit a
       JOIN (SELECT audit_id, MAX(id) AS last FROM review_audit GROUP BY audit_id) h
         ON h.audit_id = a.audit_id
       JOIN review_audit latest ON latest.id = h.last
       WHERE latest.at >= ?
       ORDER BY h.last, a.id`,
    )
    .all(filter.since ?? 0) as Array<{
    auditId: string;
    designationId: string;
    event: string;
    at: number;
  }>;
  const byId = new Map<string, ReviewHistory>();
  for (const row of rows) {
    const history = byId.get(row.auditId) ?? {
      auditId: row.auditId,
      designationId: row.designationId,
      requestedAt: row.at,
      latestEvent: row.event,
      latestAt: row.at,
      attention: null,
      events: [],
    };
    history.events.push({ event: row.event, at: row.at });
    history.latestEvent = row.event;
    history.latestAt = row.at;
    history.attention = attentionOf(row.event);
    byId.set(row.auditId, history);
  }
  const all = [...byId.values()];
  const histories = all.slice(-filter.limit);
  return { total: all.length, shown: histories.length, histories };
}
