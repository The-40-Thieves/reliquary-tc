import {
  type PersonasConfig,
  ServerConfigSchema,
  type VaultKind,
  type VaultMemoryDefenseConfig,
} from "@the-40-thieves/reliquary-tc-shared";
import { expect, it, vi } from "vitest";
import { FolderAcl } from "../src/acl";
import {
  addReviewerDesignation,
  revokeReviewerDesignation,
} from "../src/auth/as-reviewer-designations";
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

function fixture() {
  const memoryDefense = { mode: "redact" as const, pii: false };
  const toolVisibility = { ...ALLOW_ALL, disabled: [] as string[] };
  let observe: WriteNoteConfirmationObserver | undefined;
  let observationCount = 0;
  let observerUnavailable = false;
  const v = makeTestVault({
    files: { "agenda.md": BEFORE },
    memoryDefense,
    registryOpts: { toolVisibility },
    onWriteNoteConfirmationRequired: (plan, ctx) => {
      observationCount++;
      if (observerUnavailable) throw new Error("fixture observer unavailable");
      observe?.(plan, ctx);
    },
  });
  const oauth = openMemoryDb();
  provisionOauthDb(oauth);
  const auth = ServerConfigSchema.parse({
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
  const as = auth.as;
  if (!as) throw new Error("missing test AS config");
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
      .run(id, id, `https://${id}.example/cb`, scope, RESOURCE, v.id, NOW);
  }
  const designation = addReviewerDesignation(oauth, {
    username: "operator",
    grantId: "writer",
    readGrantId: "reader",
    vaults: [v.id],
    now: NOW,
  });
  if (!designation) throw new Error("missing test designation");
  const caller = {
    callerSub: "operator",
    clientId: "writer",
    grantId: "writer",
    vault: v.id,
    resource: RESOURCE,
  };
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
  let prepared: ReturnType<typeof prepareWriteNoteReview>;
  let reviewAcl = v.acl;
  let reviewMemoryDefense: VaultMemoryDefenseConfig = memoryDefense;
  let reviewRequireCas = false;
  let reviewKind: VaultKind = "private";
  let reviewPersonas: PersonasConfig | undefined;
  let reviewAuth = auth;
  let policyLookups = 0;
  observe = (plan, context) => {
    prepared = prepareWriteNoteReview(plan, context, {
      db: oauth,
      as,
      currentVaultPolicy: () => {
        policyLookups++;
        return {
          root: v.vaultRegistry.resolve(v.id).root,
          acl: reviewAcl,
          kind: reviewKind,
          registry: v.registry,
          personas: reviewPersonas,
          auth: reviewAuth,
          writePolicy: { requireCas: reviewRequireCas, memoryDefense: reviewMemoryDefense },
        };
      },
    });
  };
  return {
    ...v,
    oauth,
    designation,
    ctx,
    prepared: () => prepared,
    observationCount: () => observationCount,
    stopObserver: () => {
      observerUnavailable = true;
    },
    policyLookups: () => policyLookups,
    setReviewAcl: (acl: FolderAcl) => {
      reviewAcl = acl;
    },
    setReviewWritePolicy: (md: VaultMemoryDefenseConfig, requireCas: boolean) => {
      reviewMemoryDefense = md;
      reviewRequireCas = requireCas;
    },
    disableTool: (name: string) => {
      toolVisibility.disabled = [name];
    },
    setReviewKind: (kind: VaultKind) => {
      reviewKind = kind;
    },
    setReviewPersonas: (personas: PersonasConfig) => {
      reviewPersonas = personas;
    },
    changeReviewAuth: (role: string) => {
      reviewAuth = {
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
    },
    cleanup: () => {
      oauth.close();
      v.cleanup();
    },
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

async function requestReplacement(f: ReturnType<typeof fixture>, ctx = f.ctx) {
  const result = await f.call(
    "write_note",
    { vault: f.id, path: "agenda.md", mode: "overwrite", content: "# Revised agenda\n" },
    ctx,
  );
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error.code).toBe("elicit_required");
}

async function expectPreparationUnavailable(f: ReturnType<typeof fixture>, ctx = f.ctx) {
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
    let current = true;
    f.ctx.reviewCaller = () => (current ? resolve?.() : undefined);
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
    if (role === "requester") current = false;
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
