// Dispatch's side of the folder conventions check, kept out of dispatch.ts (which sits at biome's line cap).
// A tool whose output schema declares `conventions` gets its written notes checked against the SCHEMA.md
// rules that apply to them. `begin` (a mutating call, before the handler) stats the notes the call names;
// `annotate` (after the handler succeeded) re-stats them and judges only the notes that changed, plus any
// the handler reported through `ctx.noteWritten`. Advisory and fail-open: a check that throws is reported
// through onInternalError and the write stands without a `conventions` key.
import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { err } from "@the-40-thieves/reliquary-tc-shared";
import {
  blockingDelta,
  checkNote,
  judges,
  judgesDeletes,
  judgesEdits,
  judgesNearNames,
} from "../../conventions/check";
import { DELETE_TOOLS, deleteWarnings } from "../../conventions/deletes";
import { editWarnings } from "../../conventions/edits";
import { hasLinkRules, noteLookup } from "../../conventions/links";
import { type NameLookup, NoteNames, readableNotePaths } from "../../conventions/naming";
import { nearNameWarnings } from "../../conventions/near-names";
import {
  type ConventionsScope,
  evictConventionsLayer,
  resolveConventions,
} from "../../conventions/resolve";
import { CONVENTIONS_KEY, type ConventionWarning, NOTE_MAX_BYTES } from "../../conventions/schema";
import { WIKI_SCHEMA_FILE } from "../../conventions/wiki-layout";
import { capWarningsOut, MAX_SCAN_WARNINGS } from "../../util/scan-caps";
import { createSliceYielder } from "../../util/scan-steps";
import { CROSS_NOTE_REWRITE_TOOLS } from "../../vault/acl-audit";
import { enforcePathAcl } from "../../vault/acl-path";
import { callerMayReadNote } from "../../vault/cas";
import { parseNoteLenient } from "../../vault/frontmatter";
import {
  buildVaultIndex,
  type ExtractedLink,
  extractNoteLinks,
  type VaultIndex,
} from "../../vault/links";
import { readNoteBounded } from "../../vault/notes-io";
import { contentHash, normalizeVaultPath, resolveVaultPath } from "../../vault/paths";
import type { VaultRegistry } from "../../vault/registry";
import { type NoteWriteGate, withWriteGate } from "../../vault/write-gate";
import { vaultArgOf } from "./input-binding";
import { isOverflow } from "./result-governance";
import type { CallerContext, ConventionsSink, RegistryOptions, ToolDefinition } from "./types";

/** Notes a single call may name: the rest are not stat'd, so a bulk call cannot make begin unbounded. */
const MAX_NAMED_NOTES = 500;

export interface ConventionsDispatch {
  begin(def: ToolDefinition, input: unknown, ctx: CallerContext): Promise<void>;
  /** Runs a mutating handler with the write gate installed (see conventions/write-gate.ts). A call that
   *  took no pending check runs `fn` as is. */
  run<T>(def: ToolDefinition, ctx: CallerContext, fn: () => T): T;
  annotate(def: ToolDefinition, out: unknown, ctx: CallerContext): Promise<void>;
  /** A mutating call that failed before it settled: drop the pending check and the noteWritten hook. */
  abandon(ctx: CallerContext): void;
  /** True only when `e` is the very convention_blocked refusal the write gate raised in this call,
   *  and no write was let through before it or after it: a positive "refused before any write". */
  refusedBeforeWrite(e: unknown): boolean;
}

interface PendingCheck {
  def: ToolDefinition;
  vault: string;
  root: string;
  state: object;
  noted: Set<string>;
}

/** The gate's verdict is a convention refusal only when the error carries this code. */
const isConventionBlocked = (e: unknown): boolean =>
  (e as { code?: unknown } | null)?.code === "convention_blocked";

/** True when an object schema has `key` at its top level. */
function shapeHas(schema: unknown, key: string): boolean {
  const shape = (schema as { shape?: Record<string, unknown> } | undefined)?.shape;
  return shape !== undefined && Object.hasOwn(shape, key);
}

/** True when the tool's advertised output schema has a `conventions` key: only those pay for the check. */
const declaresConventions = (def: ToolDefinition): boolean =>
  shapeHas(def.outputSchema, CONVENTIONS_KEY);

export function conventionsScope(
  sink: ConventionsSink | undefined,
  rootResolver: RegistryOptions["rootResolver"],
  onInternalError: RegistryOptions["onInternalError"],
  maxResponseBytes: number,
): ConventionsDispatch {
  let pending: PendingCheck | undefined;
  // The gate's refusal, kept while no write has been let through in this call.
  let refusal: unknown;
  let wrote = false;
  return {
    async begin(def, input, ctx) {
      pending = undefined;
      refusal = undefined;
      wrote = false;
      if (sink === undefined || !declaresConventions(def)) return;
      const vault = vaultArgOf(def, input) ?? ctx.vaultId;
      const root = rootResolver?.(vault);
      if (root === undefined) return;
      const noted = new Set<string>();
      ctx.noteWritten = (rel) => {
        noted.add(rel);
      };
      try {
        pending = { def, vault, root, noted, state: await sink.begin(def, input, ctx, root) };
      } catch (e) {
        // A delete the archive rule refuses is refused here, before dispatch asks for confirmation.
        if (isConventionBlocked(e)) throw e;
        report(onInternalError, `conventions:${def.name}`, vault, e);
      }
    },
    async annotate(def, out, ctx) {
      const p = pending;
      pending = undefined;
      delete ctx.noteWritten;
      if (p === undefined || p.def !== def || sink === undefined) return;
      if (typeof out !== "object" || out === null) return;
      try {
        const field = await sink.check(p.state, out, ctx, p.root, p.noted);
        // Advisory: a field that would push the committed response over the byte budget is dropped, not raised.
        if (field !== undefined && !isOverflow(sizeWith(out, field), maxResponseBytes))
          (out as { conventions?: object }).conventions = field;
      } catch (e) {
        report(onInternalError, `conventions:${def.name}`, p.vault, e);
      }
    },
    run(def, ctx, fn) {
      const p = pending;
      if (sink?.gate === undefined || p === undefined || p.def !== def) return fn();
      let gate: NoteWriteGate;
      try {
        gate = sink.gate(p.state, ctx, p.root);
      } catch (e) {
        report(onInternalError, `conventions:${def.name}`, p.vault, e);
        return fn();
      }
      // Fail-open: a refusal stops the write; any other fault is reported and the write goes ahead.
      const guarded: NoteWriteGate = {
        check(abs, text) {
          try {
            gate.check(abs, text);
          } catch (e) {
            if (isConventionBlocked(e)) {
              if (!wrote) refusal = e;
              throw e;
            }
            report(onInternalError, `conventions:${def.name}`, p.vault, e);
          }
        },
        origin(destRel, srcRel) {
          gate.origin?.(destRel, srcRel);
        },
        proved(rel) {
          gate.proved?.(rel);
        },
        wrote() {
          wrote = true;
          refusal = undefined;
        },
      };
      return withWriteGate(guarded, fn);
    },
    abandon(ctx) {
      pending = undefined;
      delete ctx.noteWritten;
    },
    refusedBeforeWrite(e) {
      return refusal !== undefined && refusal === e && !wrote;
    },
  };
}

/** The serialized size of the response were `field` added: what dispatch's overflow check will measure. */
function sizeWith(out: object, field: object): number {
  return Buffer.byteLength(JSON.stringify({ ...out, [CONVENTIONS_KEY]: field }), "utf8");
}

/** Reports an internal fault; a reporter that itself throws must not turn a committed write into an error. */
export function report(
  onInternalError: RegistryOptions["onInternalError"],
  name: string,
  vault: string,
  e: unknown,
): void {
  try {
    onInternalError?.(name, vault, e);
  } catch {
    // best-effort: the write stands
  }
}

/** The `.md` paths a call names under `op` that the caller's ACL allows it, in pathAcl order, capped. */
function namedNotes(
  def: ToolDefinition,
  input: unknown,
  ctx: CallerContext,
  root: string,
  wanted: "write" | "delete" = "write",
): string[] {
  if (!def.pathAcl) return [];
  let named: ReturnType<NonNullable<ToolDefinition["pathAcl"]>>;
  try {
    named = def.pathAcl(input, { root });
  } catch {
    return [];
  }
  const out = new Set<string>();
  for (const { op, path } of named) {
    if (op !== wanted || out.size >= MAX_NAMED_NOTES) continue;
    // Normalised as the handler normalises its own path, so the stat keys and the result's path agree.
    let rel: string;
    try {
      rel = normalizeVaultPath(path);
      if (!/\.md$/i.test(rel)) continue;
      enforcePathAcl(ctx.acl, wanted, rel, root, ctx.grantedScopes);
    } catch {
      continue;
    }
    out.add(rel);
  }
  return [...out];
}

/** A note's identity on disk: changes on any rewrite, so an untouched pre-existing note keeps its key. */
function stampOf(root: string, rel: string): string | null {
  try {
    const s = statSync(resolveVaultPath(root, rel), { bigint: true });
    return s.isFile() ? `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}` : null;
  } catch {
    return null;
  }
}

/** The hash of `rel` the write itself reported under `key`, when the result names that note. */
function reportedHash(
  result: unknown,
  rel: string,
  key: "content_hash" | "prev_hash",
): string | undefined {
  const r = result as { path?: unknown } & Record<string, unknown>;
  return r.path === rel && typeof r[key] === "string" ? (r[key] as string) : undefined;
}

/** True when the write reported the note's bytes before it as the bytes after it: a rewrite that changed nothing. */
function rewroteSameBytes(result: unknown, rel: string): boolean {
  const before = reportedHash(result, rel, "prev_hash");
  return before !== undefined && before === reportedHash(result, rel, "content_hash");
}

/** What the rules read of one note: its frontmatter (null when it has none, or its YAML is broken)
 *  and, when a link rule applies to it, its links. */
interface Judged {
  fm: ReturnType<typeof parseNoteLenient>["frontmatter"];
  links: ExtractedLink[];
}

function judgedOf(text: string, rel: string, withLinks: boolean): Judged {
  const note = parseNoteLenient(text, rel);
  return { fm: note.frontmatter, links: withLinks ? extractNoteLinks(note) : [] };
}

/** The note as the caller may see it after the write; undefined to skip the note. */
function noteOf(
  ctx: CallerContext,
  root: string,
  rel: string,
  result: unknown,
  withLinks: boolean,
): Judged | undefined {
  if (!callerMayReadNote(ctx, root, rel)) return undefined;
  try {
    const { raw } = readNoteBounded(resolveVaultPath(root, rel), NOTE_MAX_BYTES);
    if (raw === null) return undefined;
    const hash = reportedHash(result, rel, "content_hash");
    if (hash !== undefined && contentHash(raw) !== hash) return undefined; // changed again since the write
    return judgedOf(raw, rel, withLinks);
  } catch {
    return undefined;
  }
}

/** The sink dispatch wires: stats at begin, checks the changed notes at annotate. Pure over the disk. */
/** The vault's wiki and raw folder names, read at check time so a vault added at runtime is covered. */
function foldersOf(
  registry: Pick<VaultRegistry, "resolve">,
  vaultId: string,
): Pick<ConventionsScope, "wikiFolders" | "rawFolders" | "caseInsensitive"> {
  try {
    const v = registry.resolve(vaultId);
    return {
      wikiFolders: v.wikiFolders,
      rawFolders: v.rawFolders,
      caseInsensitive: v.caseInsensitive,
    };
  } catch {
    return {};
  }
}

/** One mutating call's check state: the named write notes (their stat at begin), the tool, and the
 *  per-path rules resolved once, shared by the write gate and the post-write annotate. */
interface CheckState {
  stamps: ReadonlyMap<string, string | null>;
  tool: string;
  effs: Map<string, ReturnType<typeof resolveConventions>>;
  /** What the gate parsed of each note it judged, with the hash of the bytes it parsed. */
  parsed: Map<string, Judged & { hash: string }>;
  /** The source note each move or copy destination announced (noteWriteOrigin), keyed by destination. */
  origins: Map<string, string>;
  /** The notes the caller may read, listed by one walk on the first verdict of the call that needs
   *  them (a unique name, a link target) and kept; `names` and `index` are built from it. */
  notes?: string[];
  names?: NoteNames;
  index?: VaultIndex | undefined;
  /** The notes the gate has let through: each holds its name against the notes written after it. */
  passed: Set<string>;
  /** Read-before-edit: whether the tool's input takes prev_hash, the notes whose supplied hash
   *  matched, and whether each note was there before the call wrote it (named notes from their
   *  stat at begin, the others from the gate's first sight of them). */
  takesHash: boolean;
  proved: Set<string>;
  existed: Map<string, boolean>;
  /** Archive-instead-of-delete: the warn-level violations of this call's delete, reported once it lands. */
  unarchived: ConventionWarning[];
}

/** The vault's readable notes plus the notes this call has passed. */
function listingOf(st: CheckState, ctx: CallerContext, root: string): string[] {
  st.notes ??= [...readableNotePaths(root, ctx.acl, ctx.grantedScopes), ...st.passed];
  return st.notes;
}

/** The unique-name lookup of this call: the vault's readable notes plus the notes the call has passed,
 *  less the notes it moves away (every source the call announced, so a batch is judged on the names it
 *  leaves behind). A copy's source stays, so it still holds its name. */
const namesOf =
  (st: CheckState, ctx: CallerContext, root: string): NameLookup =>
  (path) => {
    st.names ??= new NoteNames(listingOf(st, ctx, root));
    const gone = st.tool === "copy_note" ? [] : st.origins.values();
    return st.names.excluding(new Set(gone))(path);
  };

/** The near-duplicate-name lookup of this call, over the same notes as namesOf and less the same. */
const nearOf = (st: CheckState, ctx: CallerContext, root: string) => {
  st.names ??= new NoteNames(listingOf(st, ctx, root));
  return st.names.near(new Set(st.tool === "copy_note" ? [] : st.origins.values()));
};

/** The link-target lookup of this call: a target resolves only to a note the caller may read. */
const linksTo = (st: CheckState, ctx: CallerContext, root: string) =>
  noteLookup(() => {
    st.index ??= buildVaultIndex(listingOf(st, ctx, root));
    return st.index;
  });

/** What the gate already parsed of `rel`, when the write reported those same bytes: the annotate
 *  reuses it instead of reading and parsing the note again. Undefined otherwise. */
function gatedNote(
  st: CheckState,
  ctx: CallerContext,
  root: string,
  rel: string,
  result: unknown,
): Judged | undefined {
  const seen = st.parsed.get(rel);
  if (seen === undefined || reportedHash(result, rel, "content_hash") !== seen.hash)
    return undefined;
  return callerMayReadNote(ctx, root, rel) ? seen : undefined;
}

/** `abs` relative to `base`, or undefined when it is not strictly inside it. */
function insideOf(base: string, abs: string): string | undefined {
  const r = relative(base, abs);
  return r === "" || r === ".." || r.startsWith(`..${sep}`) || isAbsolute(r) ? undefined : r;
}

/** `p` with its nearest existing ancestor resolved by the OS (symlinks and Windows short names
 *  expanded) and the not-yet-existing tail kept as written. */
function canonical(p: string): string {
  let head = p;
  let tail = "";
  for (;;) {
    try {
      return join(realpathSync.native(head), tail);
    } catch {
      const up = dirname(head);
      if (up === head) return p;
      tail = join(basename(head), tail);
      head = up;
    }
  }
}

/** The vault-relative posix path of `abs` under `root`, or undefined when it is outside the root.
 *  The sinks hand over the path they write, which may be the resolved form of a root spelled through
 *  a symlink or a Windows 8.3 short name (C:\Users\RUNNER~1), so the root's real path is tried too. */
function vaultRelOf(root: string, abs: string): string | undefined {
  const r = insideOf(root, abs) ?? insideOf(canonical(root), canonical(abs));
  if (r === undefined) return undefined;
  try {
    return normalizeVaultPath(r.split(sep).join("/"));
  } catch {
    return undefined;
  }
}

/** Rules for `rel` as the caller sees them, resolved once per call and path. */
function effOf(
  st: CheckState,
  registry: Pick<VaultRegistry, "resolve">,
  ctx: CallerContext,
  root: string,
  rel: string,
): ReturnType<typeof resolveConventions> {
  const memo = st.effs.get(rel);
  if (memo !== undefined) return memo;
  const eff = resolveConventions(
    {
      vaultId: ctx.vaultId,
      root,
      acl: ctx.acl,
      grantedScopes: ctx.grantedScopes,
      ...foldersOf(registry, ctx.vaultId),
    },
    rel,
  );
  st.effs.set(rel, eff);
  return eff;
}

/** True when some rule in the effective set is levelled `block`. */
function hasBlockRule(eff: ReturnType<typeof resolveConventions>): boolean {
  const blocks = (m: Record<string, { value: string }>): boolean =>
    Object.values(m).some((l) => l.value === "block");
  return (
    eff.placementSeverity?.value === "block" ||
    blocks(eff.filenameSeverity ?? {}) ||
    blocks(eff.linkSeverity ?? {}) ||
    blocks(eff.severity) ||
    Object.values(eff.types).some((t) => blocks(t.severity))
  );
}

/** The note on disk before the write, as the caller may see it: undefined when there is no such note,
 *  the caller may not read it, or it is over NOTE_MAX_BYTES (judged as new, so nothing of it leaks);
 *  its `fm` is null when its YAML is broken. A move or copy does not use it: its source is judged
 *  from the bytes being written. */
function beforeNote(
  ctx: CallerContext,
  root: string,
  rel: string,
  withLinks: boolean,
): Judged | undefined {
  if (!callerMayReadNote(ctx, root, rel)) return undefined;
  try {
    const { raw } = readNoteBounded(resolveVaultPath(root, rel), NOTE_MAX_BYTES);
    return raw === null ? undefined : judgedOf(raw, rel, withLinks);
  } catch {
    return undefined;
  }
}

/** The blocking violations the write of `text` at `rel` would add: none for a write that is not judged. */
function addedBlocking(
  st: CheckState,
  registry: Pick<VaultRegistry, "resolve">,
  ctx: CallerContext,
  root: string,
  rel: string,
  text: string,
): ReturnType<typeof blockingDelta> {
  // Warn-only (design decision 7): a restore, and a backlink rewrite of a note the call did not name.
  if (st.tool === "restore_note") return [];
  if (CROSS_NOTE_REWRITE_TOOLS.has(st.tool) && !st.stamps.has(rel)) return [];
  const eff = effOf(st, registry, ctx, root, rel);
  if (!judges(eff, rel) || !hasBlockRule(eff)) return [];
  const withLinks = hasLinkRules(eff);
  const note = judgedOf(text, rel, withLinks);
  const { fm } = note;
  st.parsed.set(rel, { hash: contentHash(text), ...note });
  const src = st.origins.get(rel);
  const names = namesOf(st, ctx, root);
  const resolve = linksTo(st, ctx, root);
  const after = { links: note.links, resolve };
  if (src === undefined) {
    const was = beforeNote(ctx, root, rel, withLinks);
    const before = { links: was?.links ?? [], resolve };
    return blockingDelta(eff, rel, was?.fm, fm, undefined, names, { before, after });
  }
  // A move or copy writes the source's bytes, but for the links the tool repointed to moved notes. The
  // verdict judges the bytes being written (no size bound, no disk read): each violation they have
  // under the destination's rules counts only if the source's own bytes did not have it under the
  // source's rules. A source the caller cannot read gets no verdict, so nothing of it shows.
  if (!callerMayReadNote(ctx, root, src)) return [];
  const origin = { eff: effOf(st, registry, ctx, root, src), path: src };
  return blockingDelta(eff, rel, fm, fm, origin, names, { before: after, after });
}

/** The read-before-edit violation the write at `rel` makes, if any. A move or copy destination and a
 *  backlink rewrite are not edits of the call's own. `atGate` is true before the write: the one
 *  moment a note the call did not name can be seen as it was. After it, a note that is gone was
 *  moved or deleted, not edited. */
function unreadEdit(
  st: CheckState,
  registry: Pick<VaultRegistry, "resolve">,
  ctx: CallerContext,
  root: string,
  rel: string,
  atGate: boolean,
): ReturnType<typeof editWarnings> {
  if (st.origins.has(rel)) return [];
  if (CROSS_NOTE_REWRITE_TOOLS.has(st.tool) && !st.stamps.has(rel)) return [];
  const eff = effOf(st, registry, ctx, root, rel);
  if (!judgesEdits(eff, rel)) return [];
  // A caller who may not read the note cannot hold its hash: the rule does not apply to them.
  if (!callerMayReadNote(ctx, root, rel)) return [];
  if (atGate && !st.existed.has(rel)) st.existed.set(rel, stampOf(root, rel) !== null);
  if (!atGate && stampOf(root, rel) === null) return [];
  return editWarnings(eff, rel, {
    existed: st.existed.get(rel) === true,
    proved: st.proved.has(rel),
    tool: st.tool,
    takesHash: st.takesHash,
  });
}

/** Throws the convention_blocked refusal when the write at `abs` would add a blocking violation. */
function judgeWrite(
  st: CheckState,
  registry: Pick<VaultRegistry, "resolve">,
  ctx: CallerContext,
  root: string,
  abs: string,
  text: string,
): void {
  const rel = vaultRelOf(root, abs);
  if (rel === undefined) return;
  // A note the call did not name: its first sight says whether the call creates it (near-names.ts).
  if (!st.existed.has(rel) && judgesNearNames(effOf(st, registry, ctx, root, rel), rel))
    st.existed.set(rel, stampOf(root, rel) !== null);
  // A missing prev_hash is a violation of the call, so the write always adds it. restore_note is
  // warn-only here as it is for every other rule.
  const unread = unreadEdit(st, registry, ctx, root, rel, true).filter(
    (w) => w.level === "block" && st.tool !== "restore_note",
  );
  const delta = [...unread, ...addedBlocking(st, registry, ctx, root, rel, text)];
  const how = unread.map((w) => `. ${w.message}`).join("");
  if (delta.length === 0) {
    // A note let through holds its name against the notes this call writes after it.
    st.passed.add(rel);
    st.names?.add(rel);
    if (st.notes !== undefined) {
      st.notes.push(rel);
      st.index = undefined;
    }
    return;
  }
  throw err.conventionBlocked(
    `this write would add ${delta.length} folder convention violation(s) marked block; nothing was written${how}`,
    {
      path: rel,
      violations: delta.slice(0, MAX_SCAN_WARNINGS),
      violations_omitted: Math.max(0, delta.length - MAX_SCAN_WARNINGS),
    },
  );
}

/** The archive-instead-of-delete violations of a delete tool's call, for the notes the caller may
 *  delete. One marked block refuses the call here: begin runs before dispatch asks for confirmation,
 *  so nobody is asked to approve a delete that would then be refused. */
function unarchivedDeletes(
  st: CheckState,
  registry: Pick<VaultRegistry, "resolve">,
  def: ToolDefinition,
  input: unknown,
  ctx: CallerContext,
  root: string,
): ConventionWarning[] {
  if (!DELETE_TOOLS.has(def.name)) return [];
  const found: ConventionWarning[] = [];
  for (const rel of namedNotes(def, input, ctx, root, "delete")) {
    const eff = effOf(st, registry, ctx, root, rel);
    if (judgesDeletes(eff, rel)) found.push(...deleteWarnings(eff, rel));
  }
  const first = found.find((w) => w.level === "block");
  if (first === undefined) return found;
  const blocking = found.filter((w) => w.level === "block");
  throw err.conventionBlocked(
    `this delete is refused by a folder convention marked block; nothing was deleted and no confirmation was asked for. ${first.message}`,
    { path: first.path, violations: blocking, violations_omitted: 0 },
  );
}

export function conventionsChecker(registry: Pick<VaultRegistry, "resolve">): ConventionsSink {
  return {
    async begin(def, input, ctx, root) {
      const stamps = new Map<string, string | null>();
      for (const rel of namedNotes(def, input, ctx, root)) stamps.set(rel, stampOf(root, rel));
      const existed = new Map<string, boolean>();
      for (const [rel, stamp] of stamps) existed.set(rel, stamp !== null);
      const state: CheckState = {
        stamps,
        tool: def.name,
        effs: new Map(),
        parsed: new Map(),
        origins: new Map(),
        passed: new Set(),
        takesHash: shapeHas(def.inputSchema, "prev_hash"),
        proved: new Set(),
        existed,
        unarchived: [],
      };
      state.unarchived = unarchivedDeletes(state, registry, def, input, ctx, root);
      return state;
    },
    gate(pending, ctx, root) {
      const st = pending as CheckState;
      return {
        check: (abs, text) => judgeWrite(st, registry, ctx, root, abs, text),
        origin: (destRel, srcRel) => {
          st.origins.set(destRel, srcRel);
        },
        proved: (rel) => {
          st.proved.add(rel);
        },
      };
    },
    async check(pending, result, ctx, root, noted) {
      const st = pending as CheckState;
      const { stamps } = st;
      if (ctx.signal?.aborted) return undefined;
      const candidates = new Set<string>();
      for (const [rel, before] of stamps) if (stampOf(root, rel) !== before) candidates.add(rel);
      for (const rel of noted) candidates.add(rel);
      // A stat that moved on a rewrite of identical bytes is not a change to the note.
      for (const rel of candidates) if (rewroteSameBytes(result, rel)) candidates.delete(rel);
      // A SCHEMA.md this call wrote is re-read before any note in its folder is judged against it.
      for (const rel of candidates)
        if (basename(rel) === WIKI_SCHEMA_FILE) {
          evictConventionsLayer(ctx.vaultId, rel);
          st.effs.clear();
        }

      const yieldSlice = createSliceYielder(ctx.signal);
      const warnings: ReturnType<typeof checkNote> = [...st.unarchived];
      const files = new Map<string, { path: string; message: string }>();
      let filesOmitted = 0;
      for (const rel of candidates) {
        await yieldSlice();
        if (ctx.signal?.aborted) return undefined;
        const eff = effOf(st, registry, ctx, root, rel);
        warnings.push(...unreadEdit(st, registry, ctx, root, rel, false));
        const note =
          gatedNote(st, ctx, root, rel, result) ??
          noteOf(ctx, root, rel, result, hasLinkRules(eff));
        if (note === undefined) continue;
        const links = { links: note.links, resolve: linksTo(st, ctx, root) };
        warnings.push(...checkNote(eff, rel, note.fm, namesOf(st, ctx, root), links));
        if (st.existed.get(rel) === false && judgesNearNames(eff, rel))
          warnings.push(...nearNameWarnings(eff, rel, nearOf(st, ctx, root)));
        for (const f of eff.fileWarnings) files.set(`${f.path}\0${f.message}`, f);
        filesOmitted = Math.max(filesOmitted, eff.fileWarningsOmitted);
      }
      // A layer's file warnings are reported only for a SCHEMA.md this call wrote, or for a layer that a
      // note this call judged broke: an unrelated SCHEMA.md problem does not make a clean write noisy.
      const wrote = new Set([...candidates].filter((rel) => basename(rel) === WIKI_SCHEMA_FILE));
      const broke = new Set(warnings.map((w) => w.source));
      const fileList = [...files.values()].filter((f) => wrote.has(f.path) || broke.has(f.path));
      if (warnings.length === 0 && fileList.length === 0) return undefined;
      const fileOverflow = Math.max(0, fileList.length - MAX_SCAN_WARNINGS);
      return {
        ...capWarningsOut(warnings),
        ...(fileList.length > 0 ? { file_warnings: fileList.slice(0, MAX_SCAN_WARNINGS) } : {}),
        ...(fileList.length > 0 && filesOmitted + fileOverflow > 0
          ? { file_warnings_omitted: filesOmitted + fileOverflow }
          : {}),
      };
    },
  };
}
