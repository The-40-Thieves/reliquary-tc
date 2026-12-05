import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { expect, it, vi } from "vitest";
import { FolderAcl } from "../src/acl";
import { addReviewerDesignation } from "../src/auth/as-reviewer-designations";
import { openOauthDb } from "../src/auth/oauth-db";
import { appendReviewAudit } from "../src/auth/review-audit";
import { provisionCacheDb } from "../src/db/provision";
import { MetricsRecorder } from "../src/metrics/registry";
import { initializeManagedReviewAudit } from "../src/runtime/managed-review-audit";
import { startManagedReviewLifecycle } from "../src/runtime/managed-review-lifecycle";
import { wireTransports } from "../src/runtime/transport-wiring";
import { createReadNoteTool } from "../src/tools/m1/notes/read";
import { createWriteNoteTool } from "../src/tools/m1/notes/write";
import type { WriteNoteConfirmationObserver } from "../src/tools/m1/notes/write-plan";
import { buildMemoryDefenseLookup } from "../src/util/memory-defense";
import * as caseSensitivity from "../src/vault/case-sensitivity";
import {
  hasManagedReviewOwnership,
  installManagedWriteOwnership,
} from "../src/vault/managed-write-ownership";
import { hardDelete, moveNoReplace, stageNoteWrite, writeNoteAtomic } from "../src/vault/notes-io";
import { resolveVaultPath } from "../src/vault/paths";
import { VaultRegistry } from "../src/vault/registry";
import { openMemoryDb } from "./helpers";
import { managedReviewRegistryFixture, preparedReviewFixture } from "./review-fixture";
import { makeTempDir, rmTemp } from "./tmp";

it("recovers interrupted history only on the owned managed service connection", async () => {
  const dir = makeTempDir("managed-review-audit-");
  const cfg = ServerConfigSchema.parse({
    cacheDir: dir,
    vaults: [{ id: "v1", path: dir, caseSensitive: true }],
    auth: {
      mode: "jwt",
      requireJti: true,
      resource: "https://example.invalid/mcp",
      as: {
        enabled: true,
        issuer: "https://example.invalid",
        clients: [
          { clientId: "agent", name: "Agent", redirectUris: ["https://agent.example/cb"] },
          { clientId: "reader", name: "Reader", redirectUris: ["https://reader.example/cb"] },
        ],
      },
    },
    transports: { stdio: false, http: { enabled: false } },
    observability: { prometheus: { enabled: true, bind: "127.0.0.1", port: 0 } },
  });
  const now = 1_800_000_000_000;
  let owned = true;
  try {
    const vaultRegistry = new VaultRegistry(cfg.vaults);
    const root = vaultRegistry.resolve("v1").root;
    const first = await openOauthDb(cfg);
    try {
      appendReviewAudit(first.db, {
        auditId: "history",
        designationId: "designation",
        event: "requested",
        at: now,
      });
    } finally {
      first.close();
    }
    const opened = await openOauthDb(cfg);
    try {
      expect(opened.db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
      expect(() => initializeManagedReviewAudit(opened.db, root, now + 1)).toThrow(
        "managed review audit unavailable",
      );
      expect(opened.db.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
        { event: "requested" },
      ]);
      installManagedWriteOwnership(root, () => owned);
      expect(initializeManagedReviewAudit(opened.db, root, now + 1)).toBe(1);
      expect(opened.db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 2 });
      expect(initializeManagedReviewAudit(opened.db, root, now + 2)).toBe(0);
    } finally {
      opened.close();
    }
    const reopened = await openOauthDb(cfg);
    try {
      expect(reopened.db.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
        { event: "requested" },
        { event: "invalidated" },
      ]);
      expect(reopened.db.prepare("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
      appendReviewAudit(reopened.db, {
        auditId: "next-history",
        designationId: "designation",
        event: "requested",
        at: now + 3,
      });
    } finally {
      reopened.close();
    }
    const cache = openMemoryDb();
    try {
      provisionCacheDb(cache);
      let acl = new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] });
      const registry = managedReviewRegistryFixture(vaultRegistry, () => acl);
      const memoryDefense = buildMemoryDefenseLookup(cfg.vaults);
      const noteDeps = {
        vaultRegistry,
        version: "test",
        startedAt: 0,
        embeddings: { provider: "none", model: "none" },
        memoryDefense,
      };
      let observe: WriteNoteConfirmationObserver | undefined;
      registry.register(createReadNoteTool(noteDeps));
      registry.register(createWriteNoteTool(noteDeps, (plan, ctx) => observe?.(plan, ctx)));
      const deps = {
        config: cfg,
        managedReviewDeployment: true,
        version: "test",
        registry,
        vaultRegistry,
        db: cache,
        firstVaultId: "v1",
        acl,
        memoryDefenseForM1: memoryDefense,
        jobQueue: {},
        metrics: new MetricsRecorder(),
      } as unknown as Parameters<typeof wireTransports>[0];
      const wiring = await wireTransports(deps);
      const currentPolicy = wiring.managedReviewPolicy;
      let prepareAgain: (() => unknown) | undefined;
      // Simulate the managed Linux filesystem's case behavior on Windows.
      const caseProbe = vi.spyOn(caseSensitivity, "pathCaseFolding").mockReturnValue(false);
      try {
        writeFileSync(join(root, "agenda.md"), "Before");
        expect(currentPolicy).toBeTypeOf("function");
        expect(vaultRegistry.resolve("v1")).toMatchObject({
          rootCanonical: true,
          caseInsensitive: false,
          kind: "private",
        });
        expect(hasManagedReviewOwnership(root)).toBe(true);
        expect(vaultRegistry.folderPins.forAcl(resolveVaultPath(root, "agenda.md")).kind).toBe(
          "none",
        );
        expect(registry.aclFor("v1")).toBe(acl);
        expect(currentPolicy?.("v1", "agenda.md")).toMatchObject({
          root,
          kind: "private",
          acl,
          registry,
          writePolicy: {
            requireCas: cfg.writes.requireCas,
            memoryDefense: memoryDefense("v1"),
          },
        });
        expect(currentPolicy?.("other", "agenda.md")).toBeUndefined();
        expect(currentPolicy?.("v1", "agenda.txt")).toBeUndefined();
        owned = false;
        expect(currentPolicy?.("v1", "agenda.md")).toBeUndefined();
        owned = true;
        caseProbe.mockReturnValue(null);
        expect(currentPolicy?.("v1", "agenda.md")).toBeUndefined();
        caseProbe.mockReturnValue(false);
        const originalAcl = acl;
        acl = new FolderAcl({ readOnly: true, defaultScopes: [], rules: [] });
        expect(currentPolicy?.("v1", "agenda.md")).toBeUndefined();
        acl = originalAcl;
        expect(currentPolicy?.("v1", "agenda.md")?.acl).toBe(acl);
        const initialCas = cfg.writes.requireCas;
        cfg.writes.requireCas = !initialCas;
        expect(currentPolicy?.("v1", "agenda.md")).toBeUndefined();
        cfg.writes.requireCas = initialCas;
        const configured = cfg.vaults[0];
        if (!configured) throw new Error("fixture vault unavailable");
        configured.memoryDefense = { mode: "redact", pii: false };
        expect(currentPolicy?.("v1", "agenda.md")).toBeUndefined();
        delete configured.memoryDefense;
        expect(currentPolicy?.("v1", "agenda.md")?.registry).toBe(registry);
        const reviews = wiring.managedReviews;
        expect(reviews).toBeDefined();
        if (!reviews) throw new Error("managed review lifecycle unavailable");
        const history = await openOauthDb(cfg);
        try {
          history.db
            .prepare(
              "INSERT INTO users (sub, username, password_hash, created_at) VALUES ('operator', 'operator', 'fixture', ?)",
            )
            .run(now);
          for (const [client, scope] of [
            ["agent", "read:notes write:notes"],
            ["reader", "read:notes"],
          ]) {
            history.db
              .prepare(
                `INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, vault, created_at)
               VALUES (?, 'operator', ?, ?, ?, ?, 'v1', ?)`,
              )
              .run(client, client, `https://${client}.example/cb`, scope, cfg.auth.resource, now);
          }
          const designation = addReviewerDesignation(history.db, {
            username: "operator",
            grantId: "agent",
            readGrantId: "reader",
            vaults: ["v1"],
            now,
          });
          if (!designation) throw new Error("missing reviewer designation");
          const ctx = {
            caller: "operator",
            authenticated: true,
            authVerified: true,
            authClient: "agent",
            vaultBound: true,
            vaultId: "v1",
            transport: "http" as const,
            reviewDeliveryUnavailable: "delivery_unsupported" as const,
            grantedScopes: new Set(["read:notes", "write:notes"]),
            db: cache,
            acl,
            reviewCaller: () => ({
              callerSub: "operator",
              clientId: "agent",
              grantId: "agent",
              vault: "v1",
              resource: "https://example.invalid/mcp",
            }),
          };
          let comparison: ReturnType<NonNullable<typeof wiring.managedReviewPreparation>>;
          observe = (plan, ctx) => {
            comparison = wiring.managedReviewPreparation?.(plan, ctx);
            prepareAgain = () => wiring.managedReviewPreparation?.(plan, ctx);
          };
          const result = await registry.dispatch(
            "write_note",
            {
              vault: "v1",
              path: "agenda.md",
              mode: "overwrite",
              content: "After",
            },
            ctx,
          );
          expect(result.ok).toBe(false);
          if (!result.ok) expect(result.error.code).toBe("elicit_required");
          expect(comparison).toMatchObject({
            designationId: designation.id,
            effect: { before: "Before", after: "After", root, rel: "agenda.md", vaultId: "v1" },
          });
          if (!comparison) throw new Error("missing private preparation");
          expect(readFileSync(join(root, "agenda.md"), "utf8")).toBe("Before");
          expect(
            history.db
              .prepare("SELECT event FROM review_audit WHERE designation_id = ?")
              .all(designation.id),
          ).toEqual([]);
          expect(reviews.add(comparison, Date.now())).toBeDefined();
          expect(
            history.db
              .prepare("SELECT event FROM review_audit WHERE audit_id = ? ORDER BY id")
              .all("next-history"),
          ).toEqual([{ event: "requested" }, { event: "invalidated" }]);
        } finally {
          history.close();
        }
      } finally {
        caseProbe.mockRestore();
        await wiring.close();
      }
      expect(currentPolicy?.("v1", "agenda.md")).toBeUndefined();
      expect(prepareAgain).toBeTypeOf("function");
      expect(prepareAgain?.()).toBeUndefined();
      const closed = await openOauthDb(cfg);
      try {
        expect(
          closed.db
            .prepare(
              "SELECT event FROM review_audit WHERE audit_id NOT IN ('history', 'next-history') ORDER BY id",
            )
            .all(),
        ).toEqual([{ event: "requested" }, { event: "invalidated" }]);
        vi.useFakeTimers();
        vi.setSystemTime(now + 4);
        const lifecycle = startManagedReviewLifecycle(closed.db, root);
        try {
          const data = preparedReviewFixture(
            { vaultId: "v1", root, rel: "agenda.md", before: "Before", after: "After" },
            "operator",
            "timer-designation",
          );
          expect(lifecycle.store.add(data, Date.now())).toBeDefined();
          const events = () =>
            closed.db
              .prepare("SELECT event FROM review_audit WHERE designation_id = ? ORDER BY id")
              .all("timer-designation");
          vi.advanceTimersByTime(899_999);
          expect(events()).toEqual([{ event: "requested" }]);
          vi.advanceTimersByTime(1);
          expect(events()).toEqual([{ event: "requested" }, { event: "expired" }]);
          vi.setSystemTime(Date.now() + 30 * 86_400_000);
          expect(lifecycle.reap()).toBeGreaterThanOrEqual(2);
          expect(events()).toEqual([]);
          const path = join(root, "agenda.md");
          const other = join(root, "other.md");
          expect(lifecycle.store.add(data, Date.now())).toBeDefined();
          writeNoteAtomic(other, "Unrelated note");
          expect(events()).toEqual([{ event: "requested" }]);
          stageNoteWrite(path, "After", false).discard();
          expect(events()).toEqual([{ event: "requested" }]);
          writeNoteAtomic(path, "Before", false);
          expect(events()).toEqual([{ event: "requested" }, { event: "invalidated" }]);
          expect(lifecycle.store.add(data, Date.now())).toBeDefined();
          stageNoteWrite(path, "Before", false).commit();
          expect(events()).toHaveLength(4);
          expect(events().at(-1)).toEqual({ event: "invalidated" });
          expect(lifecycle.store.add(data, Date.now())).toBeDefined();
          const moved = join(root, "moved.md");
          moveNoReplace(path, moved);
          expect(events()).toHaveLength(6);
          expect(events().at(-1)).toEqual({ event: "invalidated" });
          moveNoReplace(moved, path);
          vi.advanceTimersByTime(900_000);
          expect(lifecycle.store.add(data, Date.now())).toBeDefined();
          hardDelete(path);
          expect(events()).toHaveLength(8);
          expect(events().at(-1)).toEqual({ event: "invalidated" });
          writeNoteAtomic(path, "Before");
          expect(lifecycle.store.add(data, Date.now())).toBeDefined();
          const failure = vi
            .spyOn(lifecycle.store, "invalidateWritePaths")
            .mockImplementationOnce(() => {
              throw new Error("fixture observer failure");
            });
          try {
            writeNoteAtomic(path, "Before", false);
            expect(readFileSync(path, "utf8")).toBe("Before");
            expect(events()).toHaveLength(10);
            expect(events().at(-1)).toEqual({ event: "invalidated" });
            expect(lifecycle.store.add(data, Date.now())).toBeUndefined();
            writeNoteAtomic(path, "Ordinary edit", false);
            expect(failure).toHaveBeenCalledTimes(1);
          } finally {
            failure.mockRestore();
          }
        } finally {
          lifecycle.close();
          vi.useRealTimers();
        }
      } finally {
        closed.close();
      }
    } finally {
      cache.close();
    }
  } finally {
    rmTemp(dir);
  }
});
