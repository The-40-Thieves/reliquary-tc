import { createHmac, randomBytes } from "node:crypto";
import {
  err,
  grantsAll,
  type PersonasConfig,
  type ServerConfig,
  type VaultKind,
  type VaultMemoryDefenseConfig,
} from "@the-40-thieves/reliquary-tc-shared";
import type { z } from "zod";
import type { FolderAcl } from "../../../acl";
import type { ReviewCallerIdentity } from "../../../auth/as-review-identity";
import {
  reviewerReadPolicyMatches,
  singleReviewerDesignation,
} from "../../../auth/as-reviewer-designations";
import { resolvePersona } from "../../../auth/persona";
import type { PreparedWriteNoteReview } from "../../../auth/review-prepared";
import type { Database } from "../../../db/types";
import { assessPoison } from "../../../experiential/poison";
import { canonicalJson } from "../../../hash";
import type { CallerContext, ToolRegistry } from "../../../mcp/registry";
import { isListed } from "../../../mcp/visibility";
import { enforceMemoryDefenseOnNoteWrite, MEMORY_DEFENSE_OFF } from "../../../util/memory-defense";
import { enforcePathAcl } from "../../../vault/acl-path";
import { callerMayReadNote, checkCas } from "../../../vault/cas";
import { noteExists, readNote } from "../../../vault/notes-io";
import { normalizeVaultPath, resolveVaultPath } from "../../../vault/paths";
import { captureExactNoteReplacement } from "../../../vault/persist-note";
import { MAX_REVIEW_TEXT_BYTES } from "../../../vault/review-text";
import { preflightNoteWrite } from "../../../vault/write-gate";
import {
  createModeConflictError,
  overwriteModeMissingError,
} from "../../../vault/write-mode-errors";
import type { M1Deps } from "../shared";
import type { WriteInput } from "./schemas";

/** Internal planning step of the normal authorized dispatch. It does not grant
 * read or write access, satisfy confirmation, or persist any note changes. */
export function planWriteNote(deps: M1Deps, input: z.infer<typeof WriteInput>, ctx: CallerContext) {
  const v = deps.vaultRegistry.resolve(input.vault);
  const rel = normalizeVaultPath(input.path);
  const abs = resolveVaultPath(v.root, rel);
  enforcePathAcl(ctx.acl, "write", rel, v.root, ctx.grantedScopes);
  const ex = noteExists(abs);
  if (ex.exists && ex.type === "folder") throw err.invalidInput("path is a folder", { path: rel });

  // Derived content must clear the same poison scan before anything mutates.
  const poisonAssessment =
    input.provenance === "agent_synthesis" ? assessPoison(input.content) : null;
  if (poisonAssessment?.risk === "high")
    throw err.contentRejected(
      "agent_synthesis content failed the poison scan (risk: high) and was not written",
      { path: rel, signals: poisonAssessment.signals },
    );
  if (input.mode === "create" && ex.exists) throw createModeConflictError(rel);
  if (input.mode === "overwrite" && !ex.exists) throw overwriteModeMissingError(rel);
  const willOverwrite = input.mode === "overwrite" || (input.mode === "upsert" && ex.exists);
  const requireCas = deps.requireCas === true;
  if (requireCas && willOverwrite && input.prev_hash === undefined)
    throw err.invalidInput(
      "prev_hash is required to overwrite an existing note when writes.requireCas is enabled; read the note first",
      { path: rel },
    );

  let prevHash: string | null = null;
  let prevEmpty = true;
  if (ex.exists) {
    const cur = readNote(abs);
    prevHash = cur.hash;
    prevEmpty = cur.raw.length === 0;
    checkCas({
      ctx,
      root: v.root,
      rel,
      prevHash: input.prev_hash,
      currentHash: cur.hash,
      message: "note changed since prev_hash",
    });
  }
  const mayRead = callerMayReadNote(ctx, v.root, rel);
  // Write-only callers cannot distinguish an empty note from a full one.
  const needsConfirm = ex.exists && (!prevEmpty || !mayRead);
  const mdConfig = Object.freeze({ ...(deps.memoryDefense?.(v.id) ?? MEMORY_DEFENSE_OFF) });
  // Stamp only a new note, then scan the final bytes.
  const body = ex.exists
    ? input.content
    : (deps.provenanceStamp?.stampNewNote(input.content, v.id, ctx) ?? input.content);
  const scan = enforceMemoryDefenseOnNoteWrite(mdConfig, rel, body, { metrics: deps.metrics });
  preflightNoteWrite(abs, scan.content);
  const writePolicy = Object.freeze({ requireCas, memoryDefense: mdConfig });
  return { v, rel, ex, prevHash, mayRead, needsConfirm, scan, poisonAssessment, writePolicy };
}

type WritePolicy = Readonly<{
  requireCas: boolean;
  memoryDefense: Readonly<VaultMemoryDefenseConfig>;
}>;
type ObservedWritePlan = ReturnType<typeof planWriteNote> & {
  readonly operationFingerprint: string;
};

/** Internal observation only; its result cannot satisfy native confirmation. What it returns is
 * at most a notice for the refusal text, checked where it is attached. */
export type WriteNoteConfirmationObserver = (
  plan: ObservedWritePlan,
  ctx: CallerContext,
) => unknown;

let fingerprintKey: Buffer | undefined;

/** Bound the original parsed proposal without retaining its unprocessed text. */
export function observeWriteNoteConfirmation(
  observe: WriteNoteConfirmationObserver,
  plan: ReturnType<typeof planWriteNote>,
  input: z.infer<typeof WriteInput>,
  ctx: CallerContext,
): unknown {
  if (!isWriteNoteReviewCandidate(plan, ctx)) return;
  if (
    input.content.length > MAX_REVIEW_TEXT_BYTES ||
    Buffer.byteLength(input.content, "utf8") > MAX_REVIEW_TEXT_BYTES ||
    input.path.length > 4096 ||
    input.vault.length > 4096 ||
    (input.prev_hash?.length ?? 0) > 64 ||
    input.elicit_token !== undefined ||
    (ctx.idempotencyKeyHeader?.length ?? 0) > 128
  )
    return;
  const serialized = canonicalJson(["write_note", input, ctx.idempotencyKeyHeader]);
  if (Buffer.byteLength(serialized, "utf8") > 256 * 1024) return;
  fingerprintKey ??= randomBytes(32);
  const operationFingerprint = createHmac("sha256", fingerprintKey)
    .update(serialized, "utf8")
    .digest("hex");
  return observe({ ...plan, operationFingerprint }, ctx);
}
interface VaultReviewPolicy {
  root: string;
  kind: VaultKind;
  acl: FolderAcl;
  writePolicy: WritePolicy;
  registry: Pick<ToolRegistry, "list" | "visibilityConfig">;
  personas: PersonasConfig | undefined;
  auth: ServerConfig["auth"];
}

export type CurrentVaultPolicy = (vaultId: string, rel: string) => VaultReviewPolicy | undefined;

function reviewToolPolicyMatches(
  current: VaultReviewPolicy,
  vaultId: string,
  grantedScopes: ReadonlySet<string>,
  persona: string | undefined,
): boolean {
  if (current.kind !== "private") return false;
  const resolved =
    persona === undefined ? undefined : resolvePersona(persona, vaultId, current.personas);
  if (resolved && (!resolved.ok || !grantsAll(resolved.resolution.scopes, [...grantedScopes])))
    return false;
  const tools = current.registry.list();
  const visibility = current.registry.visibilityConfig();
  const writer = {
    grantedScopes,
    readOnly: current.acl.readOnly,
    toolVisibility: resolved?.ok ? resolved.resolution.toolVisibility : undefined,
  };
  // Private disclosure requires both ordinary capabilities to remain listed,
  // including read_note for the independently designated read-only grant.
  return ["write_note", "read_note"].every((name) => {
    const tool = tools.find((def) => def.name === name);
    if (!tool || [tool.resolvePolicy, tool.resolveTarget, tool.precheck].some(Boolean))
      return false;
    if (!isListed(tool, visibility, writer)) return false;
    return (
      name !== "read_note" ||
      isListed(tool, visibility, {
        grantedScopes: ["read:notes"],
        readOnly: true,
      })
    );
  });
}

function sameWritePolicy(expected: WritePolicy, current: WritePolicy): boolean {
  return (
    expected.requireCas === current.requireCas &&
    expected.memoryDefense.mode === current.memoryDefense.mode &&
    expected.memoryDefense.pii === current.memoryDefense.pii
  );
}

function reviewerPolicyLookup(
  db: Database,
  input: Omit<Parameters<typeof reviewerReadPolicyMatches>[1], "now" | "acl" | "as"> & {
    issuer: string | undefined;
  },
  currentVaultPolicy: CurrentVaultPolicy,
  scopes: ReadonlySet<string>,
  writePolicy: WritePolicy,
  persona: string | undefined,
): (now: number) => boolean {
  const retained = Object.freeze({ ...input });
  const grantedScopes = new Set(scopes);
  return (now) => {
    try {
      const current = currentVaultPolicy(retained.caller.vault, retained.path);
      if (!current?.acl || current.root !== retained.root || current.acl.readOnly) return false;
      const as = current.auth.as;
      if (
        current.auth.mode !== "jwt" ||
        !current.auth.requireJti ||
        !as?.enabled ||
        !retained.issuer?.startsWith("https://") ||
        as.issuer !== retained.issuer ||
        current.auth.resource !== retained.caller.resource ||
        current.auth.resource !== `${retained.issuer}/mcp`
      )
        return false;
      // Do not re-scan already-redacted text as if it were the original proposal.
      if (!sameWritePolicy(writePolicy, current.writePolicy)) return false;
      if (!reviewToolPolicyMatches(current, retained.caller.vault, grantedScopes, persona))
        return false;
      if (!grantsAll(grantedScopes, ["read:notes", "write:notes"])) return false;
      if (!callerMayReadNote({ acl: current.acl, grantedScopes }, retained.root, retained.path))
        return false;
      enforcePathAcl(current.acl, "write", retained.path, retained.root, grantedScopes);
      const designation = singleReviewerDesignation(db, retained.caller);
      if (
        designation?.id !== retained.designationId ||
        designation.operatorSub !== retained.operatorSub
      )
        return false;
      return reviewerReadPolicyMatches(db, { ...retained, acl: current.acl, as, now });
    } catch {
      return false;
    }
  };
}

/** Cheap request eligibility only; the current caller and reviewer still need
 * independent authorization before any comparison is captured. */
export function isWriteNoteReviewCandidate(
  plan: ReturnType<typeof planWriteNote>,
  ctx: CallerContext,
): plan is ReturnType<typeof planWriteNote> & { prevHash: string } {
  return (
    plan.needsConfirm &&
    plan.mayRead &&
    plan.ex.exists &&
    plan.ex.type === "file" &&
    plan.prevHash !== null &&
    ctx.transport === "http" &&
    (ctx.reviewDeliveryUnavailable === "delivery_unsupported" ||
      ctx.reviewDeliveryUnavailable === "form_not_declared" ||
      ctx.reviewLinkPrompt === true) &&
    ctx.authenticated &&
    ctx.authVerified === true &&
    ctx.vaultBound === true &&
    ctx.vaultId === plan.v.id &&
    ctx.acl !== undefined &&
    !ctx.acl.readOnly &&
    (ctx.persona !== undefined || ctx.toolVisibility === undefined) &&
    grantsAll(ctx.grantedScopes, ["read:notes", "write:notes"]) &&
    !ctx.signal?.aborted &&
    !ctx.elicitToken &&
    !ctx.elicitState &&
    !ctx.hitlAnswer &&
    ctx.reviewCaller !== undefined
  );
}

type RetainedReviewRequest = Readonly<{
  currentCaller: () => ReviewCallerIdentity | undefined;
  caller: Readonly<ReviewCallerIdentity>;
}>;

function retainReviewCaller(
  ctx: CallerContext,
  plan: ObservedWritePlan,
): RetainedReviewRequest | undefined {
  const { v, rel } = plan;
  const currentCaller = ctx.reviewCaller;
  if (!currentCaller) return undefined;
  const caller = currentCaller();
  if (
    !caller ||
    caller.callerSub !== ctx.caller ||
    caller.clientId !== ctx.authClient ||
    caller.vault !== v.id ||
    !callerMayReadNote(ctx, v.root, rel)
  )
    return undefined;
  const retainedCaller = Object.freeze({
    callerSub: caller.callerSub,
    clientId: caller.clientId,
    grantId: caller.grantId,
    vault: caller.vault,
    resource: caller.resource,
  });
  return { currentCaller, caller: retainedCaller };
}

function captureReviewPreparation(
  plan: ObservedWritePlan & { prevHash: string },
  retained: RetainedReviewRequest,
  designation: NonNullable<ReturnType<typeof singleReviewerDesignation>>,
  reviewerIsCurrent: (now: number) => boolean,
): PreparedWriteNoteReview | undefined {
  const { v, rel, prevHash, scan } = plan;
  const effect = captureExactNoteReplacement({
    vaultId: v.id,
    root: v.root,
    rel,
    content: scan.content,
    expectedBefore: prevHash,
  });
  if (!effect) return undefined;
  return Object.freeze({
    currentCaller: retained.currentCaller,
    reviewerIsCurrent,
    caller: retained.caller,
    designationId: designation.id,
    operatorSub: designation.operatorSub,
    operationFingerprint: plan.operationFingerprint,
    policyRedactions: scan.redactions,
    effect,
  });
}

/** Private preparation after normal write dispatch and planning. Not a decision,
 * an authenticated browser session, or permission to execute the operation. */
export function prepareWriteNoteReview(
  plan: ObservedWritePlan,
  ctx: CallerContext,
  policy: {
    db: Database;
    as: NonNullable<ServerConfig["auth"]["as"]>;
    /** Trusted server lookup, not the original request's ACL snapshot. */
    currentVaultPolicy: CurrentVaultPolicy;
  },
): PreparedWriteNoteReview | undefined {
  if (!isWriteNoteReviewCandidate(plan, ctx)) return;
  try {
    const retained = retainReviewCaller(ctx, plan);
    if (!retained) return undefined;
    const designation = singleReviewerDesignation(policy.db, retained.caller);
    if (!designation) return undefined;
    const reviewerIsCurrent = reviewerPolicyLookup(
      policy.db,
      {
        designationId: designation.id,
        operatorSub: designation.operatorSub,
        caller: retained.caller,
        root: plan.v.root,
        path: plan.rel,
        issuer: policy.as.issuer,
      },
      policy.currentVaultPolicy,
      ctx.grantedScopes,
      plan.writePolicy,
      ctx.persona,
    );
    if (!reviewerIsCurrent((ctx.now ?? Date.now)())) return undefined;
    return captureReviewPreparation(plan, retained, designation, reviewerIsCurrent);
  } catch {
    return undefined;
  }
}
