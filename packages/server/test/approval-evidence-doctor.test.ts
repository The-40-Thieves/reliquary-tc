// hitl.approval-evidence: the operator report of what evidence exists, per client, that human
// approval works on this deployment. Read-only, and limited to names, counts, codes and times.
import { join } from "node:path";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it } from "vitest";
import { openOauthDb } from "../src/auth/oauth-db";
import { appendReviewAudit } from "../src/auth/review-audit";
import { openDatabase } from "../src/db/open";
import { provisionCacheDb } from "../src/db/provision";
import {
  type ApprovalEvidenceProbe,
  approvalEvidenceCheck,
  approvalEvidenceView,
  probeApprovalEvidence,
} from "../src/doctor/approval-evidence";
import {
  readApprovalEvidence,
  recordApprovalRefusal,
  recordReviewLinkPrompt,
} from "../src/hitl-evidence";
import { recordHitlOutcome } from "../src/hitl-telemetry";
import type { CallerContext } from "../src/mcp/registry";
import { openMemoryDb } from "./helpers";
import { makeTempDir, rmTemp } from "./tmp";

const NOW = Date.UTC(2026, 10, 2, 12, 0, 0);
const HASH = "a1".repeat(32);
const gate = { code: "elicit_required", details: { args_hash: HASH } };
const ctxOf = (db: unknown, client: string) =>
  ({
    db,
    vaultId: "private-vault",
    caller: "caller-subject",
    clientInfo: { name: client },
  }) as unknown as CallerContext;

function seed(db: unknown, at = NOW) {
  const desk = ctxOf(db, "desk");
  for (const outcome of ["offered", "accept", "decline"] as const) {
    recordHitlOutcome(
      desk,
      { tool: "write_note", argsHash: HASH, outcome, source: "form" },
      () => at,
    );
  }
  const chat = ctxOf(db, "chat");
  recordApprovalRefusal(chat, "write_note", gate, "form_not_declared", "modern", () => at + 1000);
  recordApprovalRefusal(chat, "write_note", gate, "delivery_unsupported", "modern+url", () => at);
  recordReviewLinkPrompt(chat, "write_note", gate, "modern+url", () => at);
}

function seededClients() {
  const db = openMemoryDb();
  provisionCacheDb(db);
  seed(db);
  return readApprovalEvidence(db, { sinceMs: 0 });
}

const run = (probe?: () => ApprovalEvidenceProbe, reviewVaults = 0) =>
  approvalEvidenceCheck({ windowDays: 7, reviewVaults, ...(probe ? { probe } : {}) }).run({
    serverVersion: "test",
  });

describe("hitl.approval-evidence", () => {
  it("prints one line per client: completed confirmations, refusals with their reason, times", async () => {
    const r = await run(() => ({ clients: seededClients() }));
    expect(r.status).toBe("ok");
    expect(r.summary).toBe(
      "approval evidence for 2 client(s) in the last 7d: 1 completed a native confirmation, 1 refused only",
    );
    expect(r.details).toEqual({
      window: "7d",
      clients: "2",
      "client.chat":
        "native accept=0 decline=0 cancel=0 | token accept=0 | offered=0 | " +
        "refused=2 (delivery_unsupported=1 form_not_declared=1) declared=modern,modern+url | " +
        "review link prompts=1 | last=2026-11-02T12:00:01.000Z",
      "client.desk":
        "native accept=1 decline=1 cancel=0 (form=2) | token accept=0 | offered=1 | " +
        "refused=0 | review link prompts=0 | last=2026-11-02T12:00:00.000Z",
      managedReview: "off",
    });
  });

  it("adds the review audit as counts by event when managed review is configured", async () => {
    const r = await run(
      () => ({
        clients: [],
        review: {
          events: [
            ["requested", 3],
            ["approved", 2],
            ["execution_uncertain", 1],
          ],
          lastAt: NOW,
        },
      }),
      1,
    );
    expect(r.status).toBe("ok");
    expect(r.summary).toBe(
      "no approval evidence recorded in the last 7d; review audit holds 6 event(s)",
    );
    expect(r.details).toMatchObject({
      managedReview: "config keys on for 1 vault(s)",
      "review.requested": "3",
      "review.approved": "2",
      "review.execution_uncertain": "1",
      "review.last": "2026-11-02T12:00:00.000Z",
    });
  });

  it("says what it could not read as a warning, never as an absence of evidence", async () => {
    const cache = await run(() => ({ clients: [], error: "database is locked" }));
    expect(cache.status).toBe("warning");
    expect(cache.summary).toContain("database is locked");
    const audit = await run(
      () => ({ clients: [], review: { events: [], error: "no such table" } }),
      1,
    );
    expect(audit.status).toBe("warning");
    expect(audit.details).toMatchObject({ review: "unreadable" });
    expect(audit.issues?.join(" ")).toContain("no such table");
  });

  it("is ok when not probed, and when nothing was recorded", async () => {
    const notProbed = await run();
    expect(notProbed.status).toBe("ok");
    expect(notProbed.summary).toContain("not probed");
    const empty = await run(() => ({ clients: [] }));
    expect(empty.status).toBe("ok");
    expect(empty.summary).toBe("no approval evidence recorded in the last 7d");
  });

  it("caps the client lines and counts the rest", async () => {
    const db = openMemoryDb();
    provisionCacheDb(db);
    for (let i = 0; i < 23; i++) {
      recordApprovalRefusal(ctxOf(db, `client-${i}`), "write_note", gate, "not_offered", "legacy");
    }
    const r = await run(() => ({ clients: readApprovalEvidence(db, { sinceMs: 0 }) }));
    const lines = Object.keys(r.details ?? {}).filter((key) => key.startsWith("client."));
    expect(lines).toHaveLength(20);
    expect(r.details).toMatchObject({ clients: "23", omittedClients: "3" });
  });

  it("carries no hash, caller, vault, tool, audit id or designation id", async () => {
    const r = await run(() => ({ clients: seededClients() }));
    const text = JSON.stringify(r);
    for (const secret of [HASH, "caller-subject", "private-vault", "write_note"]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe("the doctor --probe reader", () => {
  const config = (dir: string, review: boolean) =>
    ServerConfigSchema.parse({
      cacheDir: dir,
      managedReview: { enabled: review },
      vaults: [
        { id: "v1", path: dir, managedReview: { enabled: review } },
        { id: "v2", path: dir },
      ],
    });

  /** Recent and expired rows in both stores of one cache directory. */
  async function seedStores(dir: string, now: number) {
    const cache = await openDatabase(join(dir, "cache.db"), 5000);
    provisionCacheDb(cache, { version: "test" });
    seed(cache, now - 5000);
    seed(cache, now - 30 * 86_400_000);
    cache.close?.();
    const store = await openOauthDb(config(dir, true));
    const history = { auditId: "history-one", designationId: "designation-one" };
    appendReviewAudit(store.db, { ...history, event: "requested", at: now - 3000 });
    appendReviewAudit(store.db, { ...history, event: "declined", at: now - 2000 });
    const old = { ...history, auditId: "history-old", at: now - 20 * 86_400_000 };
    appendReviewAudit(store.db, { ...old, event: "requested" });
    store.close();
  }

  it("reads cache.db and, only when managed review is configured, the review audit", async () => {
    const dir = makeTempDir("approval-evidence-");
    try {
      expect(await probeApprovalEvidence(dir, 5000, { windowDays: 7, review: true })).toEqual({
        clients: [],
        review: { events: [] },
      });
      const now = Date.now();
      await seedStores(dir, now);
      const view = await approvalEvidenceView(config(dir, true), 5000, true);
      expect(view.reviewVaults).toBe(1);
      const probed = view.probe?.();
      expect(probed?.error).toBeUndefined();
      expect(probed?.clients.map((c) => [c.client, c.accept, c.refused])).toEqual([
        ["chat", 0, 2],
        ["desk", 1, 0],
      ]);
      const events = [
        ["requested", 1],
        ["declined", 1],
      ];
      expect(probed?.review).toEqual({ events, lastAt: now - 2000 });
      const report = JSON.stringify(await approvalEvidenceCheck(view).run({ serverVersion: "t" }));
      expect(report).not.toContain("history-one");
      expect(report).not.toContain("designation-one");
    } finally {
      rmTemp(dir);
    }
  });

  it("leaves the review audit unopened when managed review is not configured", async () => {
    const dir = makeTempDir("approval-evidence-off-");
    try {
      await seedStores(dir, Date.now());
      const off = await approvalEvidenceView(config(dir, false), 5000, true);
      expect(off.reviewVaults).toBe(0);
      expect(off.probe?.().review).toBeUndefined();
      expect(off.probe?.().clients).toHaveLength(2);
    } finally {
      rmTemp(dir);
    }
  });

  it("builds no probe for a static run, and opens nothing", async () => {
    const dir = makeTempDir("approval-evidence-static-");
    try {
      const view = await approvalEvidenceView(config(dir, true), 5000, undefined);
      expect(view).toEqual({ windowDays: 7, reviewVaults: 1 });
    } finally {
      rmTemp(dir);
    }
  });
});
