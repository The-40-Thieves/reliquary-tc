// Approval evidence: the code-only rows a refused confirmation and a review link prompt leave in
// event_log, and the per-client reader an operator report is built from.
import { describe, expect, it } from "vitest";
import { provisionCacheDb } from "../src/db/provision";
import {
  parseEvidenceDetail,
  promptCaps,
  readApprovalEvidence,
  recordApprovalRefusal,
  recordReviewLinkPrompt,
} from "../src/hitl-evidence";
import { type HitlOutcome, type HitlSource, recordHitlOutcome } from "../src/hitl-telemetry";
import type { CallerContext } from "../src/mcp/registry";
import { openMemoryDb } from "./helpers";

const NOW = 50_000_000_000;
const HASH = "h".repeat(64);
const gate = { code: "elicit_required", details: { args_hash: HASH, tool: "write_note" } };

function cacheDb() {
  const db = openMemoryDb();
  provisionCacheDb(db);
  return db;
}

const ctxOf = (db: unknown, client?: string, route?: "facade" | "domain") =>
  ({
    db,
    vaultId: "v1",
    caller: "caller-subject",
    ...(client === undefined ? {} : { clientInfo: { name: client } }),
    ...(route === undefined ? {} : { hitlRoute: route }),
  }) as unknown as CallerContext;

function answered(db: unknown, client: string, outcome: HitlOutcome, source: HitlSource, at = NOW) {
  recordHitlOutcome(
    ctxOf(db, client),
    { tool: "write_note", argsHash: HASH, outcome, source },
    () => at,
  );
}

const rows = (db: ReturnType<typeof openMemoryDb>) =>
  db
    .prepare(
      "SELECT event_type, status, error_code, tool_name, vault_id, args_hash FROM event_log ORDER BY id",
    )
    .all();

describe("prompt capability codes", () => {
  it("is a closed set built from the era and the declared prompt modes", () => {
    expect(promptCaps(false, false, false)).toBe("legacy");
    expect(promptCaps(false, true, false)).toBe("legacy+form");
    expect(promptCaps(true, false, undefined)).toBe("modern");
    expect(promptCaps(true, true, false)).toBe("modern+form");
    expect(promptCaps(true, false, true)).toBe("modern+url");
    expect(promptCaps(true, true, true)).toBe("modern+form+url");
  });
});

describe("refusal and link prompt rows", () => {
  it("records a refusal as codes only, under the gate's own tool and vault", () => {
    const db = cacheDb();
    const error = { ...gate, details: { ...gate.details, vault: "effect-vault" } };
    recordApprovalRefusal(
      ctxOf(db, "chat client", "facade"),
      "call_capability",
      error,
      "form_not_declared",
      "modern",
      () => NOW,
    );
    expect(rows(db)).toEqual([
      {
        event_type: "hitl_refused",
        status: "skipped",
        error_code: "form_not_declared:facade:modern:chat_client",
        tool_name: "write_note",
        vault_id: "effect-vault",
        args_hash: HASH,
      },
    ]);
  });

  it("records a link prompt, and never throws when the store is unusable", () => {
    const db = cacheDb();
    recordReviewLinkPrompt(ctxOf(db, "link-client"), "write_note", gate, "modern+url", () => NOW);
    expect(rows(db).map((r: { error_code: string }) => r.error_code)).toEqual([
      "url:direct:modern+url:link-client",
    ]);
    const closed = cacheDb();
    closed.close();
    expect(() =>
      recordApprovalRefusal(ctxOf(closed, "c"), "write_note", gate, "not_offered", "legacy"),
    ).not.toThrow();
  });

  it("parses its own codes and rejects anything outside the closed sets", () => {
    expect(parseEvidenceDetail("delivery_unsupported:direct:modern+form:cli")).toEqual({
      kind: "delivery_unsupported",
      route: "direct",
      caps: "modern+form",
      client: "cli",
    });
    expect(parseEvidenceDetail("url:domain:modern+url")).toEqual({
      kind: "url",
      route: "domain",
      caps: "modern+url",
    });
    expect(parseEvidenceDetail("because:direct:modern")).toBeNull();
    expect(parseEvidenceDetail("not_offered:direct:telepathy")).toBeNull();
    expect(parseEvidenceDetail(null)).toBeNull();
  });
});

describe("readApprovalEvidence", () => {
  function seeded() {
    const db = cacheDb();
    answered(db, "desk", "offered", "form", NOW - 5000);
    answered(db, "desk", "accept", "form", NOW - 4000);
    answered(db, "desk", "decline", "request_state", NOW - 3000);
    answered(db, "desk", "accept", "token", NOW - 2000);
    const chat = ctxOf(db, "chat");
    recordApprovalRefusal(chat, "write_note", gate, "form_not_declared", "modern", () => NOW - 900);
    recordApprovalRefusal(chat, "write_note", gate, "form_not_declared", "modern", () => NOW - 800);
    recordApprovalRefusal(
      chat,
      "delete_note",
      gate,
      "delivery_unsupported",
      "modern+url",
      () => NOW,
    );
    recordReviewLinkPrompt(chat, "write_note", gate, "modern+url", () => NOW - 100);
    recordApprovalRefusal(
      ctxOf(db),
      "write_note",
      gate,
      "not_offered",
      "legacy+form",
      () => NOW - 1,
    );
    return db;
  }

  it("groups completed confirmations, refusals and link prompts by recorded client name", () => {
    const got = readApprovalEvidence(seeded(), { sinceMs: 0 });
    expect(got.map((c) => c.client)).toEqual(["(unknown)", "chat", "desk"]);
    const desk = got.find((c) => c.client === "desk");
    expect(desk).toMatchObject({
      accept: 1,
      decline: 1,
      cancel: 0,
      tokenAccept: 1,
      offered: 1,
      refused: 0,
      reviewLinks: 0,
      lastAt: NOW - 2000,
    });
    expect([...(desk?.sources ?? [])]).toEqual([
      ["form", 1],
      ["request_state", 1],
    ]);
    const chat = got.find((c) => c.client === "chat");
    expect(chat).toMatchObject({ accept: 0, refused: 3, reviewLinks: 1, lastAt: NOW });
    expect([...(chat?.reasons ?? [])]).toEqual([
      ["delivery_unsupported", 1],
      ["form_not_declared", 2],
    ]);
    expect([...(chat?.caps ?? [])]).toEqual(["modern", "modern+url"]);
  });

  it("reads only the window asked for", () => {
    const got = readApprovalEvidence(seeded(), { sinceMs: NOW - 50 });
    expect(got.map((c) => [c.client, c.refused])).toEqual([
      ["(unknown)", 1],
      ["chat", 1],
    ]);
  });

  it("ignores rows whose code it cannot parse", () => {
    const db = cacheDb();
    db.prepare(
      "INSERT INTO event_log (ts, status, error_code, event_type) VALUES (?, 'skipped', ?, 'hitl_refused')",
    ).run(NOW, "anything:at:all");
    expect(readApprovalEvidence(db, { sinceMs: 0 })).toEqual([]);
  });
});
