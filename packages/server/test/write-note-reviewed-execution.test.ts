import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ServerConfigSchema, type ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { addReviewerDesignation } from "../src/auth/as-reviewer-designations";
import { openOauthDb } from "../src/auth/oauth-db";
import { issueElicitToken } from "../src/elicit";
import type { CallerContext } from "../src/mcp/registry";
import { ALLOW_ALL } from "../src/mcp/visibility";
import { startManagedReviewLifecycle } from "../src/runtime/managed-review-lifecycle";
import { prepareWriteNoteReview } from "../src/tools/m1/notes/write-plan";
import type { ReviewedWriteExecution } from "../src/tools/m1/notes/write-reviewed";
import { MEMORY_DEFENSE_OFF } from "../src/util/memory-defense";
import { installManagedWriteOwnership } from "../src/vault/managed-write-ownership";
import { contentHash } from "../src/vault/paths";
import { makeTestVault, type TestVault } from "./m1-helpers";
import { enrolledReviewerFixture } from "./review-fixture";
import { makeTempDir, rmTemp } from "./tmp";

// The write gate is the last refusal before the effect marker; `gate.refuse` simulates it.
const gate = vi.hoisted(() => ({ refuse: false }));
vi.mock("../src/vault/write-gate", async (original) => {
  const actual = await original<typeof import("../src/vault/write-gate")>();
  const { err } = await import("@the-40-thieves/reliquary-tc-shared");
  const preflightNoteWrite: typeof actual.preflightNoteWrite = (abs, text) => {
    if (gate.refuse) throw err.invalidInput("fixture write gate refusal");
    actual.preflightNoteWrite(abs, text);
  };
  return { ...actual, preflightNoteWrite };
});

// Records what the tool hands the governed writer on each write.
const governed = vi.hoisted(() => ({ writes: [] as unknown[] }));
vi.mock("../src/vault/persist-note", async (original) => {
  const actual = await original<typeof import("../src/vault/persist-note")>();
  const persistGovernedNote: typeof actual.persistGovernedNote = (db, deps, params) => {
    governed.writes.push(params);
    return actual.persistGovernedNote(db, deps, params);
  };
  return { ...actual, persistGovernedNote };
});

const NOW = 1_800_000_000_000;
const BEFORE = "# Meeting agenda\n";
const AFTER = "# Revised agenda\n";
const ELSEWHERE = "# Edited elsewhere\n";
const RESOURCE = "https://example.invalid/mcp";
const STARTED = ["requested", "approved", "execution_started"];

type Fixture = Awaited<ReturnType<typeof reviewFixture>>;
type Hooks = { afterClaim?: () => void; reindex?: () => void };

const seam: { current?: ReviewedWriteExecution } = {};
const admission: { current?: Parameters<typeof makeTestVault>[0] } = {};
const hooks: Hooks = {};
const reindexed: string[][] = [];
let vault: TestVault;
let root: string;
let serial = 0;

beforeAll(() => {
  vault = makeTestVault({
    snapshots: { enabled: true, retention: 10 },
    registryOpts: { toolVisibility: { ...ALLOW_ALL, disabled: [] } },
    reindex: (...args) => {
      reindexed.push(args);
      hooks.reindex?.();
    },
    onWriteNoteConfirmationRequired: (plan, ctx) =>
      admission.current?.onWriteNoteConfirmationRequired?.(plan, ctx),
    reviewedWriteExecution: {
      prepare: (...args) => seam.current?.prepare(...args),
      claim: (...args) => seam.current?.claim(...args),
      finish: (...args) => seam.current?.finish(...args) ?? "uncertain",
    },
  });
  root = vault.vaultRegistry.resolve(vault.id).root;
  installManagedWriteOwnership(root, () => true);
});

afterAll(() => vault.cleanup());

function reviewConfig(dir: string) {
  return ServerConfigSchema.parse({
    cacheDir: dir,
    vaults: [{ id: vault.id, path: root, caseSensitive: true }],
    auth: {
      mode: "jwt",
      requireJti: true,
      resource: RESOURCE,
      as: {
        enabled: true,
        issuer: "https://example.invalid",
        clients: [
          { clientId: "writer", name: "Writer", redirectUris: ["https://writer.example/cb"] },
          { clientId: "reader", name: "Reader", redirectUris: ["https://reader.example/cb"] },
        ],
      },
    },
  });
}

function seedDesignation(oauth: Fixture["oauth"], sub: string) {
  for (const [id, scope] of [
    ["writer", "read:notes write:notes"],
    ["reader", "read:notes"],
  ]) {
    oauth
      .prepare(
        `INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, vault, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, sub, id, `https://${id}.example/cb`, scope, RESOURCE, vault.id, NOW);
  }
  const designation = addReviewerDesignation(oauth, {
    username: "operator",
    grantId: "writer",
    readGrantId: "reader",
    vaults: [vault.id],
    now: NOW,
  });
  if (!designation) throw new Error("fixture designation unavailable");
}

function callerContext(sub: string, clock: { now: number }): Partial<CallerContext> {
  const caller = {
    callerSub: sub,
    clientId: "writer",
    grantId: "writer",
    vault: vault.id,
    resource: RESOURCE,
  };
  return {
    caller: sub,
    authenticated: true,
    authVerified: true,
    authClient: "writer",
    vaultBound: true,
    transport: "http",
    reviewDeliveryUnavailable: "delivery_unsupported",
    grantedScopes: new Set(["read:notes", "write:notes"]),
    reviewCaller: () => caller,
    now: () => clock.now,
  };
}

/** A real vault note, a real oauth database and the real review lifecycle around its store. */
async function reviewFixture() {
  const dir = makeTempDir("obtc-reviewed-");
  const cfg = reviewConfig(dir);
  const opened = await openOauthDb(cfg);
  const oauth = opened.db;
  const clock = { now: NOW };
  const enrolled = await enrolledReviewerFixture(oauth, NOW);
  seedDesignation(oauth, enrolled.user.sub);
  const lifecycle = startManagedReviewLifecycle(oauth, root, () => clock.now);
  const rel = `agenda-${++serial}.md`;
  vault.write(rel, BEFORE);
  const as = cfg.auth.as;
  if (!as) throw new Error("fixture authorization server unavailable");
  const policy = {
    db: oauth,
    as,
    currentVaultPolicy: () => ({
      root,
      acl: vault.acl,
      kind: "private" as const,
      registry: vault.registry,
      personas: undefined,
      auth: cfg.auth,
      writePolicy: { requireCas: false, memoryDefense: MEMORY_DEFENSE_OFF },
    }),
  };
  const calls = { prepare: 0, claim: 0, finish: [] as string[] };
  const ctx = callerContext(enrolled.user.sub, clock);
  const input = { vault: vault.id, path: rel, mode: "overwrite", content: AFTER };
  return { ...enrolled, dir, opened, oauth, clock, lifecycle, rel, policy, calls, ctx, input };
}

function install(f: Fixture): { reviewId?: string; admitting: boolean } {
  const { store } = f.lifecycle;
  const state: { reviewId?: string; admitting: boolean } = { admitting: false };
  seam.current = {
    prepare: (plan, ctx) => {
      f.calls.prepare++;
      return prepareWriteNoteReview(plan, ctx, f.policy);
    },
    claim: (prepared, now) => {
      f.calls.claim++;
      const claim = store.claimExecution(prepared, now);
      if (claim) hooks.afterClaim?.();
      return claim;
    },
    finish: (claim, outcome, now) => {
      f.calls.finish.push(outcome);
      return store.finishExecution(claim, outcome, now);
    },
  };
  admission.current = {
    onWriteNoteConfirmationRequired: (plan, ctx) => {
      const prepared = state.admitting && prepareWriteNoteReview(plan, ctx, f.policy);
      if (prepared) state.reviewId = store.admit(prepared, f.clock.now)?.reviewId;
    },
  };
  return state;
}

function events(f: Fixture): string[] {
  const rows = f.oauth.prepare("SELECT event FROM review_audit ORDER BY id").all();
  return (rows as { event: string }[]).map((row) => row.event);
}

function snapshots(rel: string): number {
  const row = vault.db.prepare("SELECT COUNT(*) AS n FROM note_snapshots WHERE path = ?").get(rel);
  return (row as { n: number }).n;
}

function send(f: Fixture, over: Partial<CallerContext> = {}, input: object = f.input) {
  return vault.call("write_note", { ...input }, { ...f.ctx, ...over });
}

function expectRefused(result: ToolResult): Extract<ToolResult, { ok: false }>["error"] {
  if (result.ok) throw new Error("expected the confirmation refusal");
  expect(result.error.code).toBe("elicit_required");
  return result.error;
}

/** The first call is refused and admitted; a real passkey ceremony then approves it. */
async function approved(f: Fixture) {
  const state = install(f);
  state.admitting = true;
  const refusal = expectRefused(await send(f));
  state.admitting = false;
  const { store } = f.lifecycle;
  const { reviewId } = state;
  if (!reviewId) throw new Error("fixture review unavailable");
  expect(store.present(reviewId, f.session, NOW)).toBeDefined();
  const options = await store.beginVerification(reviewId, f.session, "approve", f.rp, () => NOW);
  if (!options) throw new Error("fixture ceremony unavailable");
  const assertion = f.authenticator.assert(options);
  expect(await store.finishApproval(reviewId, f.session, assertion, () => NOW)).toBe(true);
  expect(vault.read(f.rel)).toBe(BEFORE);
  f.clock.now = NOW + 1;
  return { reviewId, refusal };
}

async function withReview(run: (f: Fixture) => Promise<void>) {
  const f = await reviewFixture();
  try {
    await run(f);
  } finally {
    seam.current = undefined;
    admission.current = undefined;
    hooks.afterClaim = undefined;
    hooks.reindex = undefined;
    gate.refuse = false;
    reindexed.length = 0;
    f.lifecycle.close();
    f.opened.close();
    rmTemp(f.dir);
  }
}

it("writes exactly the reviewed bytes once when the approved call is resent", () =>
  withReview(async (f) => {
    const { reviewId } = await approved(f);
    const result = await send(f);
    if (!result.ok) throw new Error(`reviewed write refused: ${result.error.code}`);
    expect(result.data).toMatchObject({
      path: f.rel,
      created: false,
      mode_used: "overwrite",
      content_hash: contentHash(AFTER),
      prev_hash: contentHash(BEFORE),
    });
    expect(vault.read(f.rel)).toBe(AFTER);
    expect(snapshots(f.rel)).toBe(1);
    expect(reindexed).toEqual([[vault.id, f.rel, AFTER]]);
    expect(events(f)).toEqual([...STARTED, "execution_completed"]);
    expect(f.calls.finish).toEqual(["completed"]);
    const status = f.lifecycle.store.status(reviewId, f.ctx.reviewCaller as never, f.clock.now);
    expect(status?.state).toBe("completed");
  }));

it("hands the governed writer the reviewed replacement and the expected prior version", () =>
  withReview(async (f) => {
    await approved(f);
    governed.writes.length = 0;
    expect((await send(f)).ok).toBe(true);
    expect(governed.writes).toEqual([
      expect.objectContaining({
        expectedBefore: contentHash(BEFORE),
        expectedExactReplacement: {
          vaultId: vault.id,
          root: vault.root,
          rel: f.rel,
          before: BEFORE,
          after: AFTER,
        },
      }),
    ]);
  }));

it("keeps the review service open through the write it executes", () =>
  withReview(async (f) => {
    await approved(f);
    expect((await send(f)).ok).toBe(true);
    expect(f.lifecycle.isOpen()).toBe(true);
    expect(f.lifecycle.isAvailable()).toBe(true);
    expect(f.lifecycle.store.isOpenFor(f.oauth)).toBe(true);
    expect(events(f)).not.toContain("invalidated");
  }));

it("does not write again when the call is resent after success", () =>
  withReview(async (f) => {
    const { refusal } = await approved(f);
    expect((await send(f)).ok).toBe(true);
    const again = expectRefused(await send(f));
    expect(again.message).toBe(refusal.message);
    expect(vault.read(f.rel)).toBe(AFTER);
    expect(snapshots(f.rel)).toBe(1);
    expect(reindexed).toHaveLength(1);
    expect(f.calls.finish).toEqual(["completed"]);
    expect(events(f)).toEqual([...STARTED, "execution_completed"]);
  }));

async function expectNotExecuted(f: Fixture, result: ToolResult, refusal: { message: string }) {
  expect(expectRefused(result).message).toBe(refusal.message);
  expect(vault.read(f.rel)).toBe(BEFORE);
  expect(snapshots(f.rel)).toBe(0);
  expect(f.calls.finish).toEqual([]);
  expect(events(f)).toEqual(["requested", "approved"]);
  expect((await send(f)).ok).toBe(true);
  expect(vault.read(f.rel)).toBe(AFTER);
}

it.each([
  ["other content", { content: "# Another revision\n" }, {}],
  ["another mode", { mode: "upsert" }, {}],
  ["a body idempotency key", { options: { idempotency_key: "another-key" } }, {}],
  ["a header idempotency key", {}, { idempotencyKeyHeader: "another-key" }],
])("does not execute a resend with %s", (_name, change, over) =>
  withReview(async (f) => {
    const { refusal } = await approved(f);
    const result = await send(f, over, { ...f.input, ...change });
    await expectNotExecuted(f, result, refusal);
  }),
);

it("does not execute a resend aimed at another path", () =>
  withReview(async (f) => {
    const { refusal } = await approved(f);
    const other = `minutes-${serial}.md`;
    vault.write(other, BEFORE);
    const result = await send(f, {}, { ...f.input, path: other });
    expect(vault.read(other)).toBe(BEFORE);
    await expectNotExecuted(f, result, refusal);
  }));

it.each([
  ["another grant", (caller: object) => ({ ...caller, grantId: "another" })],
  ["another resource", (caller: object) => ({ ...caller, resource: "https://other.example/mcp" })],
  ["no live identity", () => undefined],
])("does not execute a resend from %s", (_name, change) =>
  withReview(async (f) => {
    const { refusal } = await approved(f);
    const live = f.ctx.reviewCaller?.();
    if (!live) throw new Error("fixture caller unavailable");
    const result = await send(f, { reviewCaller: () => change(live) as never });
    await expectNotExecuted(f, result, refusal);
  }),
);

it.each([
  ["an unusable native token", { elicitToken: "unavailable-fixture-value" }],
  ["a native answer", { hitlAnswer: {} as never }],
])("leaves the seam untouched when the call carries %s", (_name, over) =>
  withReview(async (f) => {
    const { refusal } = await approved(f);
    const before = { ...f.calls };
    const result = await send(f, over);
    expect(f.calls).toMatchObject({ prepare: before.prepare, claim: before.claim });
    await expectNotExecuted(f, result, refusal);
  }),
);

it("runs the native confirmation untouched when a valid native token is present", () =>
  withReview(async (f) => {
    const { refusal } = await approved(f);
    const argsHash = String((refusal.details as { args_hash?: string }).args_hash);
    const caller = f.ctx.caller as string;
    const minted = issueElicitToken(vault.db, {
      vaultId: vault.id,
      toolName: "write_note",
      argsHash,
      caller,
      now: () => f.clock.now,
    });
    const before = { ...f.calls };
    expect((await send(f, { elicitToken: minted })).ok).toBe(true);
    expect(f.calls).toEqual(before);
    expect(governed.writes.at(-1)).not.toHaveProperty("expectedExactReplacement");
    expect(vault.read(f.rel)).toBe(AFTER);
    expect(snapshots(f.rel)).toBe(1);
    expect(events(f)).toEqual(["requested", "approved", "invalidated"]);
  }));

/** A result without its timing, and without the fingerprint of one vault's own file state. */
function comparable(result: ToolResult, of: TestVault) {
  const { meta: _meta, ...rest } = result as ToolResult & { meta?: unknown };
  const text = JSON.stringify(rest, (key, value) => (key === "state_fp" ? undefined : value));
  return JSON.parse(text.replaceAll(of.root, "<root>"));
}

it("behaves exactly as before when nothing supplies the dependency", async () => {
  const plain = makeTestVault({ files: { "agenda.md": BEFORE } });
  const input = { vault: plain.id, path: "agenda.md", mode: "overwrite", content: AFTER };
  seam.current = undefined;
  try {
    vault.write("agenda.md", BEFORE);
    const refused = await plain.call("write_note", input);
    const refusal = expectRefused(refused);
    expect(comparable(await vault.call("write_note", input), vault)).toEqual(
      comparable(refused, plain),
    );
    const argsHash = String((refusal.details as { args_hash?: string }).args_hash);
    const mint = (v: TestVault) =>
      issueElicitToken(v.db, { vaultId: v.id, toolName: "write_note", argsHash, caller: "test" });
    const written = await plain.call("write_note", input, { elicitToken: mint(plain) });
    const same = await vault.call("write_note", input, { elicitToken: mint(vault) });
    expect(written.ok).toBe(true);
    expect(comparable(same, vault)).toEqual(comparable(written, plain));
    expect(plain.read("agenda.md")).toBe(AFTER);
    expect(vault.read("agenda.md")).toBe(AFTER);
  } finally {
    plain.cleanup();
  }
});

it("names the dependency only in the notes tools and the one runtime module that supplies it", () => {
  const source = join(__dirname, "..", "src");
  const naming = readdirSync(source, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts"))
    .filter((file) => /ReviewedWrite|write-reviewed/.test(readFileSync(join(source, file), "utf8")))
    .map((file) => file.replaceAll("\\", "/"))
    .sort();
  expect(naming).toEqual([
    "runtime/managed-review-admission.ts",
    "tools/m1/index.ts",
    "tools/m1/notes-tools.ts",
    "tools/m1/notes/write-reviewed.ts",
    "tools/m1/notes/write.ts",
  ]);
});

it("claims nothing once the note has changed since the approval", () =>
  withReview(async (f) => {
    const { refusal } = await approved(f);
    vault.write(f.rel, ELSEWHERE);
    expect(expectRefused(await send(f)).message).toBe(refusal.message);
    expect(vault.read(f.rel)).toBe(ELSEWHERE);
    expect(snapshots(f.rel)).toBe(0);
    expect(f.calls.finish).toEqual([]);
    expect(events(f)).toEqual(["requested", "approved", "invalidated"]);
  }));

/** The claim is spent as failed and nothing the governed writer does has happened. */
function expectFailedUnwritten(f: Fixture, onDisk: string): void {
  expect(vault.read(f.rel)).toBe(onDisk);
  expect(snapshots(f.rel)).toBe(0);
  expect(reindexed).toEqual([]);
  expect(f.calls.finish).toEqual(["failed"]);
  expect(events(f)).toEqual([...STARTED, "execution_failed"]);
}

it("fails without writing when the note changes after the claim", () =>
  withReview(async (f) => {
    const { refusal } = await approved(f);
    hooks.afterClaim = () => vault.write(f.rel, ELSEWHERE);
    const error = expectRefused(await send(f));
    expect(error.message).toBe(refusal.message);
    expectFailedUnwritten(f, ELSEWHERE);
    hooks.afterClaim = undefined;
    expectRefused(await send(f));
    expect(f.calls.finish).toEqual(["failed"]);
  }));

it("fails with the ordinary error when the write is refused before the effect marker", () =>
  withReview(async (f) => {
    await approved(f);
    hooks.afterClaim = () => {
      gate.refuse = true;
    };
    const result = await send(f);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.message).toBe("fixture write gate refusal");
    expectFailedUnwritten(f, BEFORE);
  }));

function expectUncertain(result: ToolResult): void {
  expect(result.ok).toBe(false);
  if (result.ok) return;
  expect(result.error.code).toBe("indeterminate_outcome");
  expect(result.error.message).toContain("verify");
  expect(JSON.stringify(result)).not.toContain("fixture");
  expect(JSON.stringify(result)).not.toContain("agenda\\n");
}

it("reports an uncertain outcome when the write throws after the effect marker", () =>
  withReview(async (f) => {
    await approved(f);
    hooks.reindex = () => {
      throw new Error("fixture index failure");
    };
    expectUncertain(await send(f));
    expect(vault.read(f.rel)).toBe(AFTER);
    expect(snapshots(f.rel)).toBe(1);
    expect(f.calls.finish).toEqual(["uncertain"]);
    expect(events(f)).toEqual([...STARTED, "execution_uncertain"]);
    hooks.reindex = undefined;
    expectRefused(await send(f));
    expect(snapshots(f.rel)).toBe(1);
  }));

it("reports uncertainty, not success, when the audit log cannot record the completed write", () =>
  withReview(async (f) => {
    await approved(f);
    f.oauth.exec(
      `CREATE TRIGGER refuse_completed BEFORE INSERT ON review_audit
       WHEN NEW.event = 'execution_completed'
       BEGIN SELECT RAISE(ABORT, 'fixture audit refusal'); END`,
    );
    expectUncertain(await send(f));
    expect(vault.read(f.rel)).toBe(AFTER);
    expect(snapshots(f.rel)).toBe(1);
    expect(f.calls.finish).toEqual(["completed"]);
    expect(events(f)).toEqual([...STARTED, "execution_uncertain"]);
    expect(f.lifecycle.store.isOpenFor(f.oauth)).toBe(false);
  }));

it("does not replay a keyed call whose reviewed write ended uncertain", () =>
  withReview(async (f) => {
    const keyed = { idempotencyKeyHeader: "resend-key-1" };
    f.ctx.idempotencyKeyHeader = keyed.idempotencyKeyHeader;
    await approved(f);
    hooks.reindex = () => {
      throw new Error("fixture index failure");
    };
    expectUncertain(await send(f));
    hooks.reindex = undefined;
    const prepared = f.calls.prepare;
    expectUncertain(await send(f));
    expect(f.calls.prepare).toBe(prepared);
    expect(f.calls.finish).toEqual(["uncertain"]);
    expect(snapshots(f.rel)).toBe(1);
  }));
