// The production wiring (wireM1Tools and wireTransports) around one registry, for tests that drive
// a reviewed write_note.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ServerConfigSchema, type ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { afterAll, afterEach, beforeAll, expect, vi } from "vitest";
import { FolderAcl } from "../src/acl";
import { addReviewerDesignation } from "../src/auth/as-reviewer-designations";
import { openOauthDb } from "../src/auth/oauth-db";
import { provisionCacheDb } from "../src/db/provision";
import { elicitVerifier } from "../src/elicit";
import { type CallerContext, ToolRegistry } from "../src/mcp/registry";
import { MetricsRecorder } from "../src/metrics/registry";
import type { ManagedReviewAdmission } from "../src/runtime/managed-review-admission";
import { type M1WiringDeps, wireM1Tools } from "../src/runtime/tool-wiring";
import { wireTransports } from "../src/runtime/transport-wiring";
import { buildMemoryDefenseLookup } from "../src/util/memory-defense";
import * as caseSensitivity from "../src/vault/case-sensitivity";
import { installManagedWriteOwnership } from "../src/vault/managed-write-ownership";
import { VaultRegistry } from "../src/vault/registry";
import { openMemoryDb } from "./helpers";
import { enrolledReviewerFixture } from "./review-fixture";
import { makeTempDir, rmTemp } from "./tmp";

export const BEFORE = "# Meeting agenda\n";
export const AFTER = "# Revised agenda\n";
export const ISSUER = "https://example.invalid";
export const RESOURCE = `${ISSUER}/mcp`;
export const NOTE = "agenda.md";
export const ON = { marker: "1", rootKey: true, vaultKey: true };

export type Switch = {
  marker: string | undefined;
  rootKey: boolean;
  vaultKey: boolean;
  second?: boolean;
  /** Mount the HTTP transport too. The test stubs the listener: nothing here should bind. */
  http?: boolean;
};
export type Parsed = ReturnType<typeof ServerConfigSchema.parse>;
export type Refusal = Extract<ToolResult, { ok: false }>["error"];
export type Admission = ManagedReviewAdmission;
export type Binding = Parameters<Admission["bind"]>[0];
export type Store = Binding["store"];
export type Claim = NonNullable<ReturnType<Store["claimExecution"]>>;
export type Base = ReturnType<typeof baseParts>;
export type Harness = Awaited<ReturnType<typeof wired>>;

export const cleanups: (() => Promise<void> | void)[] = [];
// Write ownership is process-lifetime state for one root, so every test shares the first vault.
export const owned = { dir: "", held: true };

beforeAll(() => {
  owned.dir = makeTempDir("live-admission-v1-");
  const root = new VaultRegistry([{ id: "v1", path: owned.dir }]).resolve("v1").root;
  installManagedWriteOwnership(root, () => owned.held);
  // Simulate the managed Linux filesystem's case behavior on Windows and macOS.
  vi.spyOn(caseSensitivity, "pathCaseFolding").mockImplementation(() => false);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  owned.held = true;
});

afterAll(() => rmTemp(owned.dir));

export function tempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  cleanups.push(() => rmTemp(dir));
  return dir;
}

export function reviewConfig(sw: Switch): Parsed {
  const cacheDir = tempDir("live-admission-cache-");
  const vault = (id: string, enabled: boolean) => {
    const path = id === "v1" ? owned.dir : tempDir("live-admission-v2-");
    writeFileSync(join(path, NOTE), BEFORE);
    return { id, path, caseSensitive: true, managedReview: { enabled } };
  };
  const client = (id: string) => ({
    clientId: id,
    name: id,
    redirectUris: [`https://${id}.example/cb`],
  });
  return ServerConfigSchema.parse({
    // The metrics listener is what opens the auth registry while HTTP stays off.
    observability: { prometheus: { enabled: true, bind: "127.0.0.1", port: 0 } },
    transports: {
      stdio: false,
      http: sw.http ? { enabled: true, host: "127.0.0.1", port: 1 } : { enabled: false },
    },
    cacheDir,
    managedReview: { enabled: sw.rootKey },
    vaults: [
      vault("v1", sw.vaultKey),
      ...(sw.second === undefined ? [] : [vault("v2", sw.second)]),
    ],
    auth: {
      mode: "jwt",
      requireJti: true,
      resource: RESOURCE,
      as: { enabled: true, issuer: ISSUER, clients: ["writer", "reader"].map(client) },
    },
  });
}

/** The registry, vaults and cache every wiring call below shares. */
export function baseParts(cfg: Parsed) {
  const vaultRegistry = new VaultRegistry(cfg.vaults);
  const acl = new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] });
  const registry = new ToolRegistry({
    aclResolver: () => acl,
    rootResolver: (id) => vaultRegistry.resolve(id).root,
    verifyElicit: elicitVerifier,
    folderPins: vaultRegistry.folderPins,
  });
  const cache = openMemoryDb();
  provisionCacheDb(cache);
  cleanups.push(() => cache.close());
  const memoryDefense = buildMemoryDefenseLookup(cfg.vaults);
  return { cfg, vaultRegistry, acl, registry, cache, memoryDefense };
}

/** Register the M1 tools exactly as the server does; the result is what it hands the transports. */
export function wireTools(
  base: Base,
  marker: string | undefined,
  metrics?: MetricsRecorder,
): Admission | undefined {
  const deps = {
    registry: base.registry,
    config: base.cfg,
    vaultRegistry: base.vaultRegistry,
    version: "test",
    startedAt: 0,
    db: base.cache,
    fts: { metadataIndex: () => ({ hasFts: false, ready: () => false }) },
    indexHealth: { notesReady: false },
    experientialOpen: false,
    memoryDefense: base.memoryDefense,
    managedReviewMode: marker,
    ...(metrics ? { metrics } : {}),
  };
  return wireM1Tools(deps as unknown as M1WiringDeps);
}

export async function wireReviewTransports(
  base: Base,
  sw: Switch,
  admission: Admission | undefined,
  metrics = new MetricsRecorder(),
) {
  const deps = {
    config: base.cfg,
    managedReviewDeployment: sw.marker === "1",
    managedReviewAdmission: admission,
    version: "test",
    registry: base.registry,
    vaultRegistry: base.vaultRegistry,
    db: base.cache,
    firstVaultId: "v1",
    acl: base.acl,
    memoryDefenseForM1: base.memoryDefense,
    jobQueue: {},
    metrics,
  };
  const wiring = await wireTransports(deps as unknown as Parameters<typeof wireTransports>[0]);
  cleanups.push(() => wiring.close());
  return wiring;
}

/** A designated reviewer with a passkey, and the writer and reader grants the designation names. */
export async function seedReviewer(cfg: Parsed) {
  const opened = await openOauthDb(cfg);
  cleanups.push(() => opened.close());
  const now = Date.now();
  const enrolled = await enrolledReviewerFixture(opened.db, now);
  const vaults = cfg.vaults.map((vault) => vault.id);
  for (const [id, scope] of [
    ["writer", "read:notes write:notes"],
    ["reader", "read:notes"],
  ]) {
    opened.db
      .prepare(
        `INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, vault, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'v1', ?)`,
      )
      .run(id, enrolled.user.sub, id, `https://${id}.example/cb`, scope, RESOURCE, now);
  }
  const designation = addReviewerDesignation(opened.db, {
    username: "operator",
    grantId: "writer",
    readGrantId: "reader",
    vaults,
    now,
  });
  if (!designation) throw new Error("fixture designation unavailable");
  return { ...enrolled, history: opened.db };
}

/** Both production wiring functions around one registry, as the composition root calls them. */
export async function wired(sw: Switch, metrics = new MetricsRecorder()) {
  const cfg = reviewConfig(sw);
  const reviewer = await seedReviewer(cfg);
  const base = baseParts(cfg);
  const admission = wireTools(base, sw.marker, metrics);
  const wiring = await wireReviewTransports(base, sw, admission, metrics);
  return { ...base, ...reviewer, wiring, admission, metrics, sub: reviewer.user.sub };
}

export function callerCtx(
  h: Pick<Harness, "cache" | "acl" | "sub">,
  vaultId: string,
): CallerContext {
  const identity = {
    callerSub: h.sub,
    clientId: "writer",
    grantId: "writer",
    vault: vaultId,
    resource: RESOURCE,
  };
  return {
    caller: h.sub,
    authenticated: true,
    authVerified: true,
    authClient: "writer",
    vaultBound: true,
    vaultId,
    transport: "http",
    reviewDeliveryUnavailable: "delivery_unsupported",
    grantedScopes: new Set(["read:notes", "write:notes"]),
    db: h.cache,
    acl: h.acl,
    reviewCaller: () => identity,
  };
}

export function send(
  h: Parameters<typeof callerCtx>[0] & Pick<Base, "registry">,
  vault = "v1",
  path = NOTE,
) {
  const input = { vault, path, mode: "overwrite", content: AFTER };
  return h.registry.dispatch("write_note", input, callerCtx(h, vault));
}

export function refused(result: ToolResult): Refusal {
  if (result.ok) throw new Error("expected the confirmation refusal");
  expect(result.error.code).toBe("elicit_required");
  return result.error;
}

export function events(h: Pick<Harness, "history">): string[] {
  const rows = h.history.prepare("SELECT event FROM review_audit ORDER BY id").all();
  return (rows as { event: string }[]).map((row) => row.event);
}

export function outstanding(h: Harness) {
  return h.wiring.managedReviews?.listForSession(h.session, Date.now()) ?? [];
}

export function noteText(h: Pick<Base, "vaultRegistry">, vault = "v1", path = NOTE): string {
  return readFileSync(join(h.vaultRegistry.resolve(vault).root, path), "utf8");
}

export function addNote(h: Pick<Base, "vaultRegistry">, path: string): void {
  const abs = join(h.vaultRegistry.resolve("v1").root, path);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, BEFORE);
}

/** The outstanding review is approved by a real passkey ceremony on the wired store. */
export async function approve(h: Harness): Promise<void> {
  const store = h.wiring.managedReviews;
  const reviewId = outstanding(h)[0]?.reviewId;
  if (!store || !reviewId) throw new Error("no outstanding review to approve");
  expect(store.present(reviewId, h.session, Date.now())).toBeDefined();
  const options = await store.beginVerification(reviewId, h.session, "approve", h.rp, Date.now);
  if (!options) throw new Error("fixture ceremony unavailable");
  const assertion = h.authenticator.assert(options);
  expect(await store.finishApproval(reviewId, h.session, assertion, Date.now)).toBe(true);
}
