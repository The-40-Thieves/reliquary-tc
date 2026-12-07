// Live admission and execution of a reviewed write_note, driven through the two production wiring
// functions (wireM1Tools and wireTransports) and the late binding between them.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ServerConfigSchema, type ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { FolderAcl } from "../src/acl";
import { addReviewerDesignation } from "../src/auth/as-reviewer-designations";
import { openOauthDb } from "../src/auth/oauth-db";
import { provisionCacheDb } from "../src/db/provision";
import { elicitVerifier } from "../src/elicit";
import { type CallerContext, ToolRegistry } from "../src/mcp/registry";
import { MetricsRecorder } from "../src/metrics/registry";
import { type M1WiringDeps, wireM1Tools } from "../src/runtime/tool-wiring";
import { wireTransports } from "../src/runtime/transport-wiring";
import { buildMemoryDefenseLookup } from "../src/util/memory-defense";
import * as caseSensitivity from "../src/vault/case-sensitivity";
import { installManagedWriteOwnership } from "../src/vault/managed-write-ownership";
import { VaultRegistry } from "../src/vault/registry";
import { openMemoryDb } from "./helpers";
import { enrolledReviewerFixture, preparedReviewFixture } from "./review-fixture";
import { makeTempDir, rmTemp } from "./tmp";

const BEFORE = "# Meeting agenda\n";
const AFTER = "# Revised agenda\n";
const ISSUER = "https://example.invalid";
const RESOURCE = `${ISSUER}/mcp`;
const NOTE = "agenda.md";
const ON = { marker: "1", rootKey: true, vaultKey: true };
const ADMISSION_MODULE = "../src/runtime/managed-review-admission";

type Switch = { marker: string | undefined; rootKey: boolean; vaultKey: boolean; second?: boolean };
type Parsed = ReturnType<typeof ServerConfigSchema.parse>;
type Refusal = Extract<ToolResult, { ok: false }>["error"];
type Prepared = ReturnType<typeof preparedReviewFixture>;
type Binding = {
  available: () => boolean;
  prepare: (plan: { v: { id: string; root: string }; rel: string }) => Prepared | undefined;
  store: {
    admit: (prepared: Prepared, now: number) => { reviewId: string; created: boolean } | undefined;
    claimExecution: (prepared: Prepared, now: number) => object | undefined;
    finishExecution: (claim: object, outcome: string, now: number) => string;
  };
};
type Admission = {
  bind: (binding: Binding) => void;
  unbind: () => void;
  observer: unknown;
  execution: {
    claim: Binding["store"]["claimExecution"];
    finish: Binding["store"]["finishExecution"];
  };
};
type Create = (config: Parsed, mode: string | undefined) => Admission | undefined;
type Base = ReturnType<typeof baseParts>;
type Harness = Awaited<ReturnType<typeof wired>>;

const made: { create?: Create } = {};
const cleanups: (() => Promise<void> | void)[] = [];
// Write ownership is process-lifetime state for one root, so every test shares the first vault.
const owned = { dir: "", held: true };

beforeAll(async () => {
  owned.dir = makeTempDir("live-admission-v1-");
  const root = new VaultRegistry([{ id: "v1", path: owned.dir }]).resolve("v1").root;
  installManagedWriteOwnership(root, () => owned.held);
  // Simulate the managed Linux filesystem's case behavior on Windows and macOS.
  vi.spyOn(caseSensitivity, "pathCaseFolding").mockImplementation(() => false);
  const loaded = await import(/* @vite-ignore */ ADMISSION_MODULE).catch(() => undefined);
  made.create = loaded?.createManagedReviewAdmission;
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  owned.held = true;
});

afterAll(() => rmTemp(owned.dir));

function tempDir(prefix: string): string {
  const dir = makeTempDir(prefix);
  cleanups.push(() => rmTemp(dir));
  return dir;
}

function reviewConfig(sw: Switch): Parsed {
  const cacheDir = tempDir("live-admission-cache-");
  const vault = (id: string, enabled: boolean) => {
    const path = id === "v1" ? owned.dir : tempDir("live-admission-v2-");
    writeFileSync(join(path, NOTE), BEFORE);
    return { id, path, caseSensitive: true, managedReview: { enabled } };
  };
  return ServerConfigSchema.parse({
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
      as: {
        enabled: true,
        issuer: ISSUER,
        clients: [
          { clientId: "writer", name: "Writer", redirectUris: ["https://writer.example/cb"] },
          { clientId: "reader", name: "Reader", redirectUris: ["https://reader.example/cb"] },
        ],
      },
    },
    transports: { stdio: false, http: { enabled: false } },
    observability: { prometheus: { enabled: true, bind: "127.0.0.1", port: 0 } },
  });
}

/** The registry, vaults and cache every wiring call below shares. */
function baseParts(cfg: Parsed) {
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

/** Register the M1 tools exactly as the server does, with the admission the server would pass. */
function wireTools(base: Base, admission: Admission | undefined): void {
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
    managedReviewAdmission: admission,
  };
  wireM1Tools(deps as unknown as M1WiringDeps);
}

async function wireReviewTransports(base: Base, sw: Switch, admission: Admission | undefined) {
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
    metrics: new MetricsRecorder(),
  };
  const wiring = await wireTransports(deps as unknown as Parameters<typeof wireTransports>[0]);
  cleanups.push(() => wiring.close());
  return wiring;
}

/** A designated reviewer with a passkey, and the writer and reader grants the designation names. */
async function seedReviewer(cfg: Parsed) {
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
async function wired(sw: Switch) {
  const cfg = reviewConfig(sw);
  const reviewer = await seedReviewer(cfg);
  const base = baseParts(cfg);
  const admission = made.create?.(cfg, sw.marker);
  wireTools(base, admission);
  const wiring = await wireReviewTransports(base, sw, admission);
  return { ...base, ...reviewer, wiring, admission, sub: reviewer.user.sub };
}

function callerCtx(h: Pick<Harness, "cache" | "acl" | "sub">, vaultId: string): CallerContext {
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

function send(
  h: Parameters<typeof callerCtx>[0] & Pick<Base, "registry">,
  vault = "v1",
  path = NOTE,
) {
  const input = { vault, path, mode: "overwrite", content: AFTER };
  return h.registry.dispatch("write_note", input, callerCtx(h, vault));
}

function refused(result: ToolResult): Refusal {
  if (result.ok) throw new Error("expected the confirmation refusal");
  expect(result.error.code).toBe("elicit_required");
  return result.error;
}

function events(h: Pick<Harness, "history">): string[] {
  const rows = h.history.prepare("SELECT event FROM review_audit ORDER BY id").all();
  return (rows as { event: string }[]).map((row) => row.event);
}

function outstanding(h: Harness) {
  return h.wiring.managedReviews?.listForSession(h.session, Date.now()) ?? [];
}

function noteText(h: Pick<Base, "vaultRegistry">, vault = "v1", path = NOTE): string {
  return readFileSync(join(h.vaultRegistry.resolve(vault).root, path), "utf8");
}

function addNote(h: Pick<Base, "vaultRegistry">, path: string): void {
  const abs = join(h.vaultRegistry.resolve("v1").root, path);
  mkdirSync(join(abs, ".."), { recursive: true });
  writeFileSync(abs, BEFORE);
}

/** The outstanding review is approved by a real passkey ceremony on the wired store. */
async function approve(h: Harness): Promise<void> {
  const store = h.wiring.managedReviews;
  const reviewId = outstanding(h)[0]?.reviewId;
  if (!store || !reviewId) throw new Error("no outstanding review to approve");
  expect(store.present(reviewId, h.session, Date.now())).toBeDefined();
  const options = await store.beginVerification(reviewId, h.session, "approve", h.rp, Date.now);
  if (!options) throw new Error("fixture ceremony unavailable");
  const assertion = h.authenticator.assert(options);
  expect(await store.finishApproval(reviewId, h.session, assertion, Date.now)).toBe(true);
}

/** The refusal a caller sees, without the fields that differ on every call. */
function visible(error: Refusal) {
  const drop = new Set(["elicit_token", "expires_at", "expires_in", "issued_at", "nonce"]);
  const details = Object.entries((error.details ?? {}) as Record<string, unknown>);
  return { ...error, details: Object.fromEntries(details.filter(([key]) => !drop.has(key))) };
}

it("admits one pending review when the marker and both keys are on", async () => {
  const h = await wired(ON);
  refused(await send(h));
  expect(events(h)).toEqual(["requested"]);
  expect(outstanding(h)).toMatchObject([{ vaultId: "v1", path: NOTE }]);
  expect(noteText(h)).toBe(BEFORE);
});

it("coalesces an identical outstanding request instead of admitting it twice", async () => {
  const h = await wired(ON);
  const first = refused(await send(h));
  const again = refused(await send(h));
  expect(visible(again)).toEqual(visible(first));
  expect(events(h)).toEqual(["requested"]);
  expect(outstanding(h)).toHaveLength(1);
});

it.each([
  ["the deployment marker is absent", { ...ON, marker: undefined }],
  ["the deployment key is off", { ...ON, rootKey: false }],
  ["the vault key is off", { ...ON, vaultKey: false }],
])("admits nothing when %s", async (_name, sw) => {
  const h = await wired(sw);
  refused(await send(h));
  expect(events(h)).toEqual([]);
  expect(outstanding(h)).toEqual([]);
  expect(noteText(h)).toBe(BEFORE);
});

it("executes the approved identical resend and records the completed execution", async () => {
  const h = await wired(ON);
  refused(await send(h));
  await approve(h);
  expect(noteText(h)).toBe(BEFORE);
  const result = await send(h);
  if (!result.ok) throw new Error(`reviewed write refused: ${result.error.code}`);
  expect(result.data).toMatchObject({ path: NOTE, created: false, mode_used: "overwrite" });
  expect(noteText(h)).toBe(AFTER);
  expect(events(h)).toEqual(["requested", "approved", "execution_started", "execution_completed"]);
});

it("answers the admitting call exactly as a server without the feature does", async () => {
  const plain = await wired({ ...ON, marker: undefined });
  const live = await wired(ON);
  const expected = refused(await send(plain));
  const admitted = refused(await send(live));
  expect(events(live)).toEqual(["requested"]);
  expect(admitted.message).toBe(expected.message);
  expect(visible(admitted)).toEqual(visible(expected));
});

it("neither admits nor claims once the review service has closed", async () => {
  const h = await wired(ON);
  addNote(h, "later.md");
  const first = refused(await send(h));
  await approve(h);
  owned.held = false;
  expect(visible(refused(await send(h)))).toEqual(visible(first));
  refused(await send(h, "v1", "later.md"));
  expect(noteText(h)).toBe(BEFORE);
  expect(events(h).filter((event) => event === "requested")).toHaveLength(1);
  expect(events(h)).not.toContain("execution_started");
  await h.wiring.close();
  expect(visible(refused(await send(h)))).toEqual(visible(first));
  expect(events(h)).not.toContain("execution_started");
});

it("stops admitting for later calls when a key is turned off in the running config", async () => {
  const h = await wired(ON);
  addNote(h, "second.md");
  addNote(h, "third.md");
  refused(await send(h));
  const vault = h.cfg.vaults[0];
  if (!vault) throw new Error("fixture vault unavailable");
  vault.managedReview = { enabled: false };
  refused(await send(h, "v1", "second.md"));
  vault.managedReview = { enabled: true };
  h.cfg.managedReview.enabled = false;
  refused(await send(h, "v1", "third.md"));
  expect(events(h)).toEqual(["requested"]);
  expect(outstanding(h)).toMatchObject([{ path: NOTE }]);
});

it("admits nothing for either vault of a two-vault server through the real preparation", async () => {
  const h = await wired({ ...ON, second: false });
  refused(await send(h, "v1"));
  refused(await send(h, "v2"));
  expect(events(h)).toEqual([]);
  expect(outstanding(h)).toEqual([]);
});

// The gate alone: the production tool wiring around a recording stand-in for the review service,
// so a call that reaches the service at all is visible.
function recorded(sw: Switch) {
  const cfg = reviewConfig(sw);
  const base = baseParts(cfg);
  const admission = made.create?.(cfg, sw.marker);
  wireTools(base, admission);
  const state = { open: true, claim: undefined as object | undefined };
  const binding = {
    available: vi.fn(() => state.open),
    prepare: vi.fn<Binding["prepare"]>((plan) =>
      preparedReviewFixture(
        { vaultId: plan.v.id, root: plan.v.root, rel: plan.rel, before: BEFORE, after: AFTER },
        "operator",
      ),
    ),
    store: {
      admit: vi.fn<Binding["store"]["admit"]>(() => ({ reviewId: "review", created: true })),
      claimExecution: vi.fn<Binding["store"]["claimExecution"]>(() => state.claim),
      finishExecution: vi.fn<Binding["store"]["finishExecution"]>(() => "completed"),
    },
  };
  admission?.bind(binding);
  return { ...base, admission, binding, state, sub: "writer-sub" };
}

function reached(r: ReturnType<typeof recorded>) {
  const { prepare, store } = r.binding;
  return {
    prepared: prepare.mock.calls.map(([plan]) => plan.v.id),
    admitted: store.admit.mock.calls.map(([prepared]) => prepared.effect.vaultId),
    claims: store.claimExecution.mock.calls.length,
  };
}

const NOTHING = { prepared: [], admitted: [], claims: 0 };

function live(r: ReturnType<typeof recorded>): Admission {
  if (!r.admission) throw new Error("managed review admission is not wired");
  return r.admission;
}

it("reaches the review service for a vault whose keys are on", async () => {
  const r = recorded({ ...ON, second: false });
  live(r);
  refused(await send(r, "v1"));
  expect(reached(r)).toEqual({ prepared: ["v1", "v1"], admitted: ["v1"], claims: 1 });
});

it("does not reach the review service for a second vault whose key is off", async () => {
  const r = recorded({ ...ON, second: false });
  live(r);
  const plain = recorded({ ...ON, marker: undefined, second: false });
  refused(await send(r, "v1"));
  const before = reached(r);
  const second = refused(await send(r, "v2"));
  expect(reached(r)).toEqual(before);
  expect(before.admitted).toEqual(["v1"]);
  expect(visible(second)).toEqual(visible(refused(await send(plain, "v2"))));
});

it("checks the called vault, not the first one, when only the second vault is on", async () => {
  const r = recorded({ ...ON, vaultKey: false, second: true });
  live(r);
  refused(await send(r, "v1"));
  expect(reached(r)).toEqual(NOTHING);
  refused(await send(r, "v2"));
  expect(reached(r).admitted).toEqual(["v2"]);
});

it.each([
  ["the deployment key is off", { ...ON, rootKey: false }],
  ["the vault key is off", { ...ON, vaultKey: false }],
])("does not reach the review service when %s", async (_name, sw) => {
  const r = recorded(sw);
  live(r);
  refused(await send(r));
  expect(reached(r)).toEqual(NOTHING);
  expect(r.binding.available).not.toHaveBeenCalled();
});

it("builds no admission at all without the deployment marker", () => {
  const cfg = reviewConfig(ON);
  if (!made.create) throw new Error("managed review admission is not wired");
  expect(made.create(cfg, undefined)).toBeUndefined();
  expect(made.create(cfg, "")).toBeUndefined();
  expect(made.create(cfg, "true")).toBeUndefined();
  expect(made.create(cfg, "1")).toBeDefined();
});

it("does not prepare, admit or claim while the review service is not open", async () => {
  const r = recorded(ON);
  live(r);
  r.state.open = false;
  refused(await send(r));
  expect(reached(r)).toEqual(NOTHING);
  r.state.open = true;
  refused(await send(r));
  expect(reached(r).admitted).toEqual(["v1"]);
});

it("stops reaching the review service once a key is turned off or the binding is cleared", async () => {
  const r = recorded(ON);
  const admission = live(r);
  refused(await send(r));
  const before = reached(r);
  r.cfg.managedReview.enabled = false;
  refused(await send(r));
  expect(reached(r)).toEqual(before);
  r.cfg.managedReview.enabled = true;
  admission.unbind();
  refused(await send(r));
  expect(reached(r)).toEqual(before);
});

it.each([
  ["the availability check", (r: ReturnType<typeof recorded>) => r.binding.available],
  ["preparation", (r: ReturnType<typeof recorded>) => r.binding.prepare],
  ["admission", (r: ReturnType<typeof recorded>) => r.binding.store.admit],
  ["the claim", (r: ReturnType<typeof recorded>) => r.binding.store.claimExecution],
])("keeps the native refusal and writes nothing when %s throws", async (_name, pick) => {
  const r = recorded(ON);
  live(r);
  const plain = recorded({ ...ON, marker: undefined });
  pick(r).mockImplementation(() => {
    throw new Error("fixture review service failure");
  });
  const result = refused(await send(r));
  expect(visible(result)).toEqual(visible(refused(await send(plain))));
  expect(noteText(r)).toBe(BEFORE);
});

it("records the outcome on the store that issued the claim, even after the binding is cleared", () => {
  const r = recorded(ON);
  const admission = live(r);
  const root = r.vaultRegistry.resolve("v1").root;
  const effect = { vaultId: "v1", root, rel: NOTE, before: BEFORE, after: AFTER };
  const prepared = preparedReviewFixture(effect, "operator");
  r.state.claim = { reviewId: "review", effect };
  const claim = admission.execution.claim(prepared, 1);
  expect(claim).toBe(r.state.claim);
  admission.unbind();
  expect(admission.execution.finish(claim as object, "completed", 2)).toBe("completed");
  expect(r.binding.store.finishExecution).toHaveBeenCalledWith(claim, "completed", 2);
  expect(admission.execution.finish({}, "completed", 3)).toBe("uncertain");
});

it("does not claim for a vault whose key is off, whatever the prepared request names", () => {
  const r = recorded({ ...ON, second: false });
  const admission = live(r);
  const root = r.vaultRegistry.resolve("v2").root;
  const effect = { vaultId: "v2", root, rel: NOTE, before: BEFORE, after: AFTER };
  r.state.claim = { reviewId: "review", effect };
  expect(admission.execution.claim(preparedReviewFixture(effect, "operator"), 1)).toBeUndefined();
  expect(r.binding.store.claimExecution).not.toHaveBeenCalled();
});
