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

type Parsed = ReturnType<typeof ServerConfigSchema.parse>;
type Cache = ReturnType<typeof openMemoryDb>;
type OauthDb = Awaited<ReturnType<typeof openOauthDb>>["db"];
type Lifecycle = ReturnType<typeof startManagedReviewLifecycle>;
type Fixture = ReturnType<typeof preparedReviewFixture>;
type Wiring = Awaited<ReturnType<typeof wireTransports>>;

type Setup = {
  cfg: Parsed;
  root: string;
  vaultRegistry: VaultRegistry;
  now: number;
  ownership: { owned: boolean };
};

type Wired = {
  registry: ReturnType<typeof managedReviewRegistryFixture>;
  aclBox: { acl: FolderAcl };
  memoryDefense: ReturnType<typeof buildMemoryDefenseLookup>;
  wiring: Wiring;
  hooks: { observe?: WriteNoteConfirmationObserver; prepareAgain?: () => unknown };
};

function auditConfig(dir: string): Parsed {
  return ServerConfigSchema.parse({
    cacheDir: dir,
    managedReview: { enabled: true },
    vaults: [{ id: "v1", path: dir, caseSensitive: true, managedReview: { enabled: true } }],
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
}

async function recoverInterruptedHistory(setup: Setup): Promise<void> {
  const { cfg, root, now, ownership } = setup;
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
    installManagedWriteOwnership(root, () => ownership.owned);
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
}

async function wireManagedRegistry(setup: Setup, cache: Cache): Promise<Wired> {
  const { cfg, vaultRegistry } = setup;
  const aclBox = { acl: new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] }) };
  const registry = managedReviewRegistryFixture(vaultRegistry, () => aclBox.acl);
  const memoryDefense = buildMemoryDefenseLookup(cfg.vaults);
  const noteDeps = {
    vaultRegistry,
    version: "test",
    startedAt: 0,
    embeddings: { provider: "none", model: "none" },
    memoryDefense,
  };
  const hooks: Wired["hooks"] = {};
  registry.register(createReadNoteTool(noteDeps));
  registry.register(createWriteNoteTool(noteDeps, (plan, ctx) => hooks.observe?.(plan, ctx)));
  const deps = {
    config: cfg,
    managedReviewDeployment: true,
    version: "test",
    registry,
    vaultRegistry,
    db: cache,
    firstVaultId: "v1",
    acl: aclBox.acl,
    memoryDefenseForM1: memoryDefense,
    jobQueue: {},
    metrics: new MetricsRecorder(),
  } as unknown as Parameters<typeof wireTransports>[0];
  const wiring = await wireTransports(deps);
  return { registry, aclBox, memoryDefense, wiring, hooks };
}

function expectOwnershipAndCase(setup: Setup, w: Wired, probe: { folding: boolean | null }): void {
  const { cfg, root, vaultRegistry } = setup;
  const { registry, aclBox, memoryDefense, wiring } = w;
  const currentPolicy = wiring.managedReviewPolicy;
  writeFileSync(join(root, "agenda.md"), "Before");
  expect(currentPolicy).toBeTypeOf("function");
  expect(vaultRegistry.resolve("v1")).toMatchObject({
    rootCanonical: true,
    caseInsensitive: false,
    kind: "private",
  });
  expect(hasManagedReviewOwnership(root)).toBe(true);
  expect(vaultRegistry.folderPins.forAcl(resolveVaultPath(root, "agenda.md")).kind).toBe("none");
  expect(registry.aclFor("v1")).toBe(aclBox.acl);
  expect(currentPolicy?.("v1", "agenda.md")).toMatchObject({
    root,
    kind: "private",
    acl: aclBox.acl,
    registry,
    writePolicy: {
      requireCas: cfg.writes.requireCas,
      memoryDefense: memoryDefense("v1"),
    },
  });
  expect(currentPolicy?.("other", "agenda.md")).toBeUndefined();
  expect(currentPolicy?.("v1", "agenda.txt")).toBeUndefined();
  setup.ownership.owned = false;
  expect(currentPolicy?.("v1", "agenda.md")).toBeUndefined();
  setup.ownership.owned = true;
  probe.folding = null;
  expect(currentPolicy?.("v1", "agenda.md")).toBeUndefined();
  probe.folding = false;
  const originalAcl = aclBox.acl;
  aclBox.acl = new FolderAcl({ readOnly: true, defaultScopes: [], rules: [] });
  expect(currentPolicy?.("v1", "agenda.md")).toBeUndefined();
  aclBox.acl = originalAcl;
  expect(currentPolicy?.("v1", "agenda.md")?.acl).toBe(aclBox.acl);
}

function expectConfigGates(setup: Setup, w: Wired): void {
  const { cfg } = setup;
  const currentPolicy = w.wiring.managedReviewPolicy;
  const initialCas = cfg.writes.requireCas;
  cfg.writes.requireCas = !initialCas;
  expect(currentPolicy?.("v1", "agenda.md")).toBeUndefined();
  cfg.writes.requireCas = initialCas;
  const configured = cfg.vaults[0];
  if (!configured) throw new Error("fixture vault unavailable");
  configured.memoryDefense = { mode: "redact", pii: false };
  expect(currentPolicy?.("v1", "agenda.md")).toBeUndefined();
  delete configured.memoryDefense;
  expect(currentPolicy?.("v1", "agenda.md")?.registry).toBe(w.registry);
  expectEnablementGates(setup, w);
}

function expectEnablementGates(setup: Setup, w: Wired): void {
  const { cfg } = setup;
  const currentPolicy = w.wiring.managedReviewPolicy;
  const configured = cfg.vaults[0];
  if (!configured) throw new Error("fixture vault unavailable");
  expect(cfg.managedReview.enabled).toBe(true);
  cfg.managedReview.enabled = false;
  expect(currentPolicy?.("v1", "agenda.md")).toBeUndefined();
  cfg.managedReview.enabled = true;
  expect(currentPolicy?.("v1", "agenda.md")?.registry).toBe(w.registry);
  configured.managedReview = { enabled: false };
  expect(currentPolicy?.("v1", "agenda.md")).toBeUndefined();
  configured.managedReview = { enabled: true };
  expect(currentPolicy?.("v1", "agenda.md")?.registry).toBe(w.registry);
}

function seedReviewerDesignation(db: OauthDb, cfg: Parsed, now: number) {
  db.prepare(
    "INSERT INTO users (sub, username, password_hash, created_at) VALUES ('operator', 'operator', 'fixture', ?)",
  ).run(now);
  for (const [client, scope] of [
    ["agent", "read:notes write:notes"],
    ["reader", "read:notes"],
  ]) {
    db.prepare(
      `INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, vault, created_at)
               VALUES (?, 'operator', ?, ?, ?, ?, 'v1', ?)`,
    ).run(client, client, `https://${client}.example/cb`, scope, cfg.auth.resource, now);
  }
  const designation = addReviewerDesignation(db, {
    username: "operator",
    grantId: "agent",
    readGrantId: "reader",
    vaults: ["v1"],
    now,
  });
  if (!designation) throw new Error("missing reviewer designation");
  return designation;
}

function reviewCtx(cache: Cache, acl: FolderAcl) {
  return {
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
}

async function dispatchReviewedWrite(
  w: Wired,
  ctx: ReturnType<typeof reviewCtx>,
  root: string,
  designationId: string,
) {
  let comparison: ReturnType<NonNullable<Wiring["managedReviewPreparation"]>>;
  w.hooks.observe = (plan, observed) => {
    comparison = w.wiring.managedReviewPreparation?.(plan, observed);
    w.hooks.prepareAgain = () => w.wiring.managedReviewPreparation?.(plan, observed);
  };
  const result = await w.registry.dispatch(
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
    designationId,
    effect: { before: "Before", after: "After", root, rel: "agenda.md", vaultId: "v1" },
  });
  if (!comparison) throw new Error("missing private preparation");
  return comparison;
}

async function expectDesignationRequest(setup: Setup, cache: Cache, w: Wired): Promise<void> {
  const { cfg, root, now } = setup;
  const reviews = w.wiring.managedReviews;
  expect(reviews).toBeDefined();
  if (!reviews) throw new Error("managed review lifecycle unavailable");
  const history = await openOauthDb(cfg);
  try {
    const designation = seedReviewerDesignation(history.db, cfg, now);
    const ctx = reviewCtx(cache, w.aclBox.acl);
    const comparison = await dispatchReviewedWrite(w, ctx, root, designation.id);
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
}

async function runPolicyPhase(setup: Setup, cache: Cache) {
  const w = await wireManagedRegistry(setup, cache);
  const probe: { folding: boolean | null } = { folding: false };
  // Simulate the managed Linux filesystem's case behavior on Windows.
  const caseProbe = vi
    .spyOn(caseSensitivity, "pathCaseFolding")
    .mockImplementation(() => probe.folding);
  try {
    expectOwnershipAndCase(setup, w, probe);
    expectConfigGates(setup, w);
    await expectDesignationRequest(setup, cache, w);
  } finally {
    caseProbe.mockRestore();
    await w.wiring.close();
  }
  return { currentPolicy: w.wiring.managedReviewPolicy, prepareAgain: w.hooks.prepareAgain };
}

function expectExpiry(lifecycle: Lifecycle, events: () => unknown[]): void {
  vi.advanceTimersByTime(899_999);
  expect(events()).toEqual([{ event: "requested" }]);
  vi.advanceTimersByTime(1);
  expect(events()).toEqual([{ event: "requested" }, { event: "expired" }]);
  vi.setSystemTime(Date.now() + 30 * 86_400_000);
  expect(lifecycle.reap()).toBeGreaterThanOrEqual(2);
  expect(events()).toEqual([]);
}

function expectInvalidations(
  root: string,
  lifecycle: Lifecycle,
  data: Fixture,
  events: () => unknown[],
): void {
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
}

function expectObserverFailure(
  root: string,
  lifecycle: Lifecycle,
  data: Fixture,
  events: () => unknown[],
): void {
  const path = join(root, "agenda.md");
  const failure = vi.spyOn(lifecycle.store, "invalidateWritePaths").mockImplementationOnce(() => {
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
}

async function expectLifecycle(setup: Setup): Promise<void> {
  const { cfg, root, now } = setup;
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
      expectExpiry(lifecycle, events);
      expectInvalidations(root, lifecycle, data, events);
      expectObserverFailure(root, lifecycle, data, events);
    } finally {
      lifecycle.close();
      vi.useRealTimers();
    }
  } finally {
    closed.close();
  }
}

it("recovers interrupted history only on the owned managed service connection", async () => {
  const dir = makeTempDir("managed-review-audit-");
  try {
    const cfg = auditConfig(dir);
    const vaultRegistry = new VaultRegistry(cfg.vaults);
    const root = vaultRegistry.resolve("v1").root;
    const setup: Setup = {
      cfg,
      root,
      vaultRegistry,
      now: 1_800_000_000_000,
      ownership: { owned: true },
    };
    await recoverInterruptedHistory(setup);
    const cache = openMemoryDb();
    try {
      provisionCacheDb(cache);
      const phase = await runPolicyPhase(setup, cache);
      expect(phase.currentPolicy?.("v1", "agenda.md")).toBeUndefined();
      expect(phase.prepareAgain).toBeTypeOf("function");
      expect(phase.prepareAgain?.()).toBeUndefined();
      await expectLifecycle(setup);
    } finally {
      cache.close();
    }
  } finally {
    rmTemp(dir);
  }
});
