import {
  type PersonasConfig,
  ServerConfigSchema,
  type VaultKind,
  type VaultMemoryDefenseConfig,
} from "@the-40-thieves/reliquary-tc-shared";
import { expect, it, vi } from "vitest";
import { FolderAcl } from "../src/acl";
import { createSession, lookupSession } from "../src/auth/as-operator-store";
import {
  addReviewerDesignation,
  revokeReviewerDesignation,
} from "../src/auth/as-reviewer-designations";
import { renderReviewPage } from "../src/auth/review-page";
import { PendingReviewStore } from "../src/auth/review-pending";
import { provisionOauthDb } from "../src/db/provision";
import type { CallerContext } from "../src/mcp/registry";
import { ALLOW_ALL } from "../src/mcp/visibility";
import type { WriteNoteConfirmationObserver } from "../src/tools/m1/notes/write-plan";
import { prepareWriteNoteReview } from "../src/tools/m1/notes/write-plan";
import { openMemoryDb } from "./helpers";
import { makeTestVault } from "./m1-helpers";

// Isolate lifecycle unit fixtures; managed-review-effect.test.ts covers the real baseline check.
vi.mock("../src/vault/review-baseline", () => ({ managedReviewBaselineMatches: () => true }));

const BEFORE = "# Meeting agenda\n";
const RESOURCE = "https://vault.example/mcp";
const NOW = 1_800_000_000_000;

type Vault = ReturnType<typeof makeTestVault>;
type Db = ReturnType<typeof openMemoryDb>;
type Auth = ReturnType<typeof ServerConfigSchema.parse>["auth"];
type As = NonNullable<Auth["as"]>;
type F = ReturnType<typeof fixture>;

type ReviewState = {
  prepared?: ReturnType<typeof prepareWriteNoteReview>;
  acl: FolderAcl;
  memoryDefense: VaultMemoryDefenseConfig;
  requireCas: boolean;
  kind: VaultKind;
  personas: PersonasConfig | undefined;
  auth: Auth;
  policyLookups: number;
};

type Observer = { current?: WriteNoteConfirmationObserver; count: number; unavailable: boolean };

type Parts = {
  v: Vault;
  oauth: Db;
  state: ReviewState;
  observer: Observer;
  toolVisibility: { disabled: string[] };
  auth: Auth;
  as: As;
};

function reviewAuthFixture(v: Vault): Auth {
  return ServerConfigSchema.parse({
    vaults: [{ id: v.id, path: v.root }],
    auth: {
      mode: "jwt",
      requireJti: true,
      resource: RESOURCE,
      as: {
        enabled: true,
        issuer: "https://vault.example",
        clients: [
          { clientId: "writer", name: "Writer", redirectUris: ["https://writer.example/cb"] },
          { clientId: "reader", name: "Reader", redirectUris: ["https://reader.example/cb"] },
        ],
      },
    },
  }).auth;
}

function seedReviewerAccess(oauth: Db, vaultId: string) {
  provisionOauthDb(oauth);
  oauth
    .prepare(
      "INSERT INTO users (sub, username, password_hash, created_at) VALUES ('operator', 'operator', 'fixture', ?)",
    )
    .run(NOW);
  for (const [id, scope] of [
    ["writer", "read:notes write:notes"],
    ["reader", "read:notes"],
  ]) {
    oauth
      .prepare(
        `INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, vault, created_at)
       VALUES (?, 'operator', ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, id, `https://${id}.example/cb`, scope, RESOURCE, vaultId, NOW);
  }
  const designation = addReviewerDesignation(oauth, {
    username: "operator",
    grantId: "writer",
    readGrantId: "reader",
    vaults: [vaultId],
    now: NOW,
  });
  if (!designation) throw new Error("missing test designation");
  return designation;
}

function reviewCallerFor(vaultId: string): {
  caller: ReturnType<typeof callerOf>;
  ctx: Partial<CallerContext>;
} {
  const caller = callerOf(vaultId);
  const ctx: Partial<CallerContext> = {
    caller: caller.callerSub,
    authenticated: true,
    authVerified: true,
    authClient: caller.clientId,
    vaultBound: true,
    transport: "http",
    reviewDeliveryUnavailable: "delivery_unsupported",
    grantedScopes: new Set(["read:notes", "write:notes"]),
    reviewCaller: () => caller,
    now: () => NOW,
  };
  return { caller, ctx };
}

function callerOf(vaultId: string) {
  return {
    callerSub: "operator",
    clientId: "writer",
    grantId: "writer",
    vault: vaultId,
    resource: RESOURCE,
  };
}

function reviewObserver(
  state: ReviewState,
  oauth: Db,
  v: Vault,
  as: As,
): WriteNoteConfirmationObserver {
  return (plan, context) => {
    state.prepared = prepareWriteNoteReview(plan, context, {
      db: oauth,
      as,
      currentVaultPolicy: () => {
        state.policyLookups++;
        return {
          root: v.vaultRegistry.resolve(v.id).root,
          acl: state.acl,
          kind: state.kind,
          registry: v.registry,
          personas: state.personas,
          auth: state.auth,
          writePolicy: { requireCas: state.requireCas, memoryDefense: state.memoryDefense },
        };
      },
    });
  };
}

function changedAuth(auth: Auth, as: As, role: string): Auth {
  return {
    ...auth,
    resource: role === "AS resource" ? "https://other.example/mcp" : auth.resource,
    as: {
      ...as,
      enabled: role !== "AS disabled",
      clients:
        role === "AS reader registration"
          ? as.clients.filter((client) => client.clientId !== "reader")
          : as.clients,
    },
  };
}

function reviewControls(p: Parts) {
  const { v, oauth, state, observer, toolVisibility, auth, as } = p;
  return {
    prepared: () => state.prepared,
    observationCount: () => observer.count,
    stopObserver: () => {
      observer.unavailable = true;
    },
    policyLookups: () => state.policyLookups,
    setReviewAcl: (acl: FolderAcl) => {
      state.acl = acl;
    },
    setReviewWritePolicy: (md: VaultMemoryDefenseConfig, requireCas: boolean) => {
      state.memoryDefense = md;
      state.requireCas = requireCas;
    },
    disableTool: (name: string) => {
      toolVisibility.disabled = [name];
    },
    setReviewKind: (kind: VaultKind) => {
      state.kind = kind;
    },
    setReviewPersonas: (personas: PersonasConfig) => {
      state.personas = personas;
    },
    changeReviewAuth: (role: string) => {
      state.auth = changedAuth(auth, as, role);
    },
    cleanup: () => {
      oauth.close();
      v.cleanup();
    },
  };
}

function fixture() {
  const memoryDefense = { mode: "redact" as const, pii: false };
  const toolVisibility = { ...ALLOW_ALL, disabled: [] as string[] };
  const observer: Observer = { count: 0, unavailable: false };
  const v = makeTestVault({
    files: { "agenda.md": BEFORE },
    memoryDefense,
    registryOpts: { toolVisibility },
    onWriteNoteConfirmationRequired: (plan, ctx) => {
      observer.count++;
      if (observer.unavailable) throw new Error("fixture observer unavailable");
      observer.current?.(plan, ctx);
    },
  });
  const oauth = openMemoryDb();
  const auth = reviewAuthFixture(v);
  const as = auth.as;
  if (!as) throw new Error("missing test AS config");
  const designation = seedReviewerAccess(oauth, v.id);
  const { ctx } = reviewCallerFor(v.id);
  const state: ReviewState = {
    acl: v.acl,
    memoryDefense,
    requireCas: false,
    kind: "private",
    personas: undefined,
    auth,
    policyLookups: 0,
  };
  observer.current = reviewObserver(state, oauth, v, as);
  return {
    ...v,
    oauth,
    designation,
    ctx,
    ...reviewControls({ v, oauth, state, observer, toolVisibility, auth, as }),
  };
}

it("prepares the final policy-processed replacement privately during ordinary write dispatch", async () => {
  const f = fixture();
  try {
    const content = `# Revised agenda\n${["token", ": ", "example-placeholder"].join("")}\n`;
    const result = await f.call(
      "write_note",
      {
        vault: f.id,
        path: "agenda.md",
        mode: "overwrite",
        content,
      },
      f.ctx,
    );
    expect(f.prepared()).toMatchObject({
      caller: { grantId: "writer", vault: f.id, resource: RESOURCE },
      operatorSub: "operator",
      policyRedactions: 1,
      effect: { before: BEFORE, after: "# Revised agenda\n[REDACTED]\n" },
    });
    expect(Object.isFrozen(f.prepared())).toBe(true);
    expect(Object.isFrozen(f.prepared()?.caller)).toBe(true);
    expect(Object.isFrozen(f.prepared()?.effect)).toBe(true);
    const fingerprint = f.prepared()?.operationFingerprint;
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(f.prepared()?.reviewerIsCurrent(NOW)).toBe(true);
    expect(f.policyLookups()).toBe(2);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("elicit_required");
    expect(JSON.stringify(result)).not.toContain("Meeting agenda");
    expect(JSON.stringify(result)).not.toContain("example-placeholder");
    expect(JSON.stringify(result)).not.toContain(fingerprint);
    expect(f.read("agenda.md")).toBe(BEFORE);
  } finally {
    f.cleanup();
  }
});

const overwriteAgenda = (f: F, content: string) =>
  f.call("write_note", { vault: f.id, path: "agenda.md", mode: "overwrite", content }, f.ctx);

it("counts redactions from the policy result only, never from what the note or caller says", async () => {
  const f = fixture();
  try {
    await overwriteAgenda(f, "# Revised agenda\n[REDACTED] redactions: 5, policyRedactions: 7\n");
    expect(f.prepared()?.policyRedactions).toBe(0);
    expect(f.prepared()?.effect.after).toContain("[REDACTED] redactions: 5");
    const secret = ["token", ": ", "example-placeholder"].join("");
    await overwriteAgenda(f, `# Revised agenda\n${secret}\nand again ${secret}\n`);
    expect(f.prepared()?.policyRedactions).toBe(2);
  } finally {
    f.cleanup();
  }
});

it("tells the reviewer that policy changed the proposal, without the redacted value", async () => {
  const f = fixture();
  const store = new PendingReviewStore(f.oauth);
  try {
    await overwriteAgenda(
      f,
      `# Revised agenda\n${["token", ": ", "example-placeholder"].join("")}\n`,
    );
    const prepared = f.prepared();
    const session = lookupSession(f.oauth, createSession(f.oauth, "operator", NOW), NOW);
    if (!prepared || !session) throw new Error("fixture review unavailable");
    const shown = store.presentWithIdentity(store.add(prepared, NOW) ?? "", session, NOW);
    if (!shown) throw new Error("fixture presentation unavailable");
    const page = renderReviewPage(shown, NOW);
    expect(page).toContain("Server policy changed this proposal before it reached you");
    expect(page).toContain("1 passage was redacted.");
    expect(page).toContain("[REDACTED]");
    expect(page).not.toContain("example-placeholder");
  } finally {
    store.close(NOW);
    f.cleanup();
  }
});

it("keeps ordinary note creation outside browser replacement preparation", async () => {
  const f = fixture();
  try {
    const result = await f.call(
      "write_note",
      { vault: f.id, path: "minutes.md", mode: "create", content: "# Meeting minutes\n" },
      f.ctx,
    );
    expect(f.prepared()).toBeUndefined();
    expect(f.observationCount()).toBe(0);
    expect(result.ok).toBe(true);
    expect(f.read("minutes.md")).toBe("# Meeting minutes\n");
  } finally {
    f.cleanup();
  }
});

it("coalesces the same operation but refuses a different operation with the same comparison", async () => {
  const f = fixture();
  try {
    await requestReplacement(f);
    const first = f.prepared();
    if (!first) throw new Error("missing comparison");
    const store = new PendingReviewStore(f.oauth);
    const id = store.add(first, NOW);
    expect(id).toBeDefined();
    await requestReplacement(f);
    const repeated = f.prepared();
    if (!repeated) throw new Error("missing repeated comparison");
    expect(store.add(repeated, NOW + 1)).toBe(id);
    const result = await f.call(
      "write_note",
      { vault: f.id, path: "agenda.md", mode: "upsert", content: "# Revised agenda\n" },
      f.ctx,
    );
    expect(result.ok).toBe(false);
    const distinct = f.prepared();
    if (!distinct) throw new Error("missing distinct comparison");
    expect(distinct.effect).toEqual(first.effect);
    expect(store.add(distinct, NOW + 2)).toBeUndefined();
    expect(store.add(first, NOW + 3)).toBe(id);
    expect(f.oauth.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
      { event: "requested" },
    ]);
    expect(f.read("agenda.md")).toBe(BEFORE);
    store.close(NOW + 4);
  } finally {
    f.cleanup();
  }
});

it.each([16_384, 16_385])(
  "bounds original UTF-8 proposal observation at %i two-byte characters",
  async (count) => {
    const f = fixture();
    try {
      const result = await f.call(
        "write_note",
        { vault: f.id, path: "agenda.md", mode: "overwrite", content: "é".repeat(count) },
        f.ctx,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe("elicit_required");
      expect(f.observationCount()).toBe(count === 16_384 ? 1 : 0);
      expect(f.read("agenda.md")).toBe(BEFORE);
    } finally {
      f.cleanup();
    }
  },
);

async function requestReplacement(f: F, ctx = f.ctx) {
  const result = await f.call(
    "write_note",
    { vault: f.id, path: "agenda.md", mode: "overwrite", content: "# Revised agenda\n" },
    ctx,
  );
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error.code).toBe("elicit_required");
}

async function expectPreparationUnavailable(f: F, ctx = f.ctx) {
  await requestReplacement(f, ctx);
  expect(f.prepared()).toBeUndefined();
  expect(f.read("agenda.md")).toBe(BEFORE);
}

it("keeps ordinary write-only requests on the native confirmation path", async () => {
  const f = fixture();
  try {
    await expectPreparationUnavailable(f, { ...f.ctx, grantedScopes: new Set(["write:notes"]) });
    expect(f.observationCount()).toBe(0);
  } finally {
    f.cleanup();
  }
});

it.each([
  { transport: "stdio" as const },
  { authVerified: false },
  { reviewCaller: undefined },
  { elicitToken: "unavailable-fixture-token" },
  { reviewDeliveryUnavailable: undefined },
])("does not observe an ineligible confirmation request (%j)", async (over) => {
  const f = fixture();
  try {
    await expectPreparationUnavailable(f, { ...f.ctx, ...over });
    expect(f.observationCount()).toBe(0);
  } finally {
    f.cleanup();
  }
});

it("does not observe an overwrite when planning rejects an outdated note version", async () => {
  const f = fixture();
  try {
    const result = await f.call(
      "write_note",
      {
        vault: f.id,
        path: "agenda.md",
        mode: "overwrite",
        content: "Revised agenda",
        prev_hash: "0".repeat(64),
      },
      f.ctx,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("concurrent_modification");
    expect(f.observationCount()).toBe(0);
    expect(f.read("agenda.md")).toBe(BEFORE);
  } finally {
    f.cleanup();
  }
});

it("preserves the native refusal when private observation is unavailable", async () => {
  const f = fixture();
  try {
    f.stopObserver();
    await expectPreparationUnavailable(f);
    expect(f.observationCount()).toBe(1);
  } finally {
    f.cleanup();
  }
});

it("does not prepare a review when the independent read grant has been revoked", async () => {
  const f = fixture();
  try {
    f.oauth.prepare("UPDATE grants SET revoked_at = ? WHERE id = 'reader'").run(NOW);
    await expectPreparationUnavailable(f);
  } finally {
    f.cleanup();
  }
});

it("requires a current, unambiguous administrative reviewer designation", async () => {
  const f = fixture();
  try {
    await requestReplacement(f);
    const prepared = f.prepared();
    if (!prepared) throw new Error("missing initial comparison");
    const store = new PendingReviewStore(f.oauth);
    expect(store.add(prepared, NOW)).toBeDefined();
    f.oauth
      .prepare(
        "INSERT INTO users (sub, username, password_hash, created_at) VALUES ('other', 'other', 'fixture', ?)",
      )
      .run(NOW);
    f.oauth
      .prepare(
        `INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, vault, created_at)
       VALUES ('other-reader', 'other', 'reader', 'https://reader.example/cb', 'read:notes', ?, ?, ?)`,
      )
      .run(RESOURCE, f.id, NOW);
    const other = addReviewerDesignation(f.oauth, {
      username: "other",
      grantId: "writer",
      readGrantId: "other-reader",
      vaults: [f.id],
      now: NOW,
    });
    if (!other) throw new Error("missing second designation");
    expect(store.expire(NOW + 1)).toBe(1);
    await expectPreparationUnavailable(f);
    revokeReviewerDesignation(f.oauth, other.id, NOW);
    await requestReplacement(f);
    expect(f.prepared()?.designationId).toBe(f.designation.id);
    revokeReviewerDesignation(f.oauth, f.designation.id, NOW);
    await expectPreparationUnavailable(f);
  } finally {
    f.cleanup();
  }
});

function withdrawAuthority(
  f: F,
  role: string,
  persona: { vaults: string[]; scopes: string[] },
  gate: { current: boolean },
): void {
  if (role === "requester") gate.current = false;
  else if (role === "reviewer")
    f.oauth.prepare("UPDATE grants SET revoked_at = ? WHERE id = 'reader'").run(NOW + 1);
  else if (role === "tool availability") f.disableTool("write_note");
  else if (role === "read tool availability") f.disableTool("read_note");
  else if (role === "vault kind") f.setReviewKind("docs");
  else if (role.startsWith("AS ")) f.changeReviewAuth(role);
  else if (role.startsWith("persona "))
    f.setReviewPersonas({
      editor: {
        ...persona,
        toolVisibility: {
          ...ALLOW_ALL,
          disabled: [role === "persona read visibility" ? "read_note" : "write_note"],
        },
      },
    });
  else if (["processing mode", "PII policy", "CAS policy"].includes(role))
    f.setReviewWritePolicy(
      { mode: role === "processing mode" ? "block" : "redact", pii: role === "PII policy" },
      role === "CAS policy",
    );
  else
    f.setReviewAcl(
      new FolderAcl({
        readOnly: role === "read-only policy",
        rules: [],
        defaultScopes: [],
        ...(role === "read path policy" ? { readPaths: ["minutes.md"] } : {}),
        ...(role === "write path policy" ? { writePaths: ["minutes.md"] } : {}),
      }),
    );
}

it.each([
  "requester",
  "reviewer",
  "read-only policy",
  "read path policy",
  "write path policy",
  "processing mode",
  "PII policy",
  "CAS policy",
  "tool availability",
  "read tool availability",
  "vault kind",
  "persona visibility",
  "persona read visibility",
  "AS resource",
  "AS disabled",
  "AS reader registration",
])("discards private pending data after %s authority withdrawal", async (role) => {
  const f = fixture();
  try {
    const resolve = f.ctx.reviewCaller;
    const gate = { current: true };
    f.ctx.reviewCaller = () => (gate.current ? resolve?.() : undefined);
    const persona = { vaults: [f.id], scopes: ["read:notes", "write:notes"] };
    if (role.startsWith("persona ")) {
      f.ctx.persona = "editor";
      f.setReviewPersonas({ editor: persona });
      f.oauth.prepare("UPDATE grants SET persona = 'editor' WHERE id = 'writer'").run();
    }
    await requestReplacement(f);
    const prepared = f.prepared();
    if (!prepared) throw new Error("fixture review unavailable");
    const store = new PendingReviewStore(f.oauth);
    expect(store.add(prepared, NOW)).toBeDefined();
    withdrawAuthority(f, role, persona, gate);
    expect(store.expire(NOW + 1)).toBe(1);
    expect(store.add(prepared, NOW + 1)).toBeUndefined();
    expect(f.oauth.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
      { event: "requested" },
      { event: "invalidated" },
    ]);
    expect(f.read("agenda.md")).toBe(BEFORE);
  } finally {
    f.cleanup();
  }
});
