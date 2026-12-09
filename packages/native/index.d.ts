// Type surface for @the-40-thieves/reliquary-tc-native (umbrella entry, index.js).
// Mirrors the napi-rs exports (src/lib.rs) and the pure-JS fallback (fallback.ts).

/** Cosine similarity between two equal-length vectors; 0 for empty/mismatched inputs. */
export declare function cosineSimilarity(a: number[], b: Float32Array | number[]): number;

/** Batched cosine: one query vs N concatenated f32 docs of length `dim`; scores in row order
 *  (empty for a bad shape). One N-API crossing for a whole candidate set. THE-504: `query` is a
 *  `Float32Array` (was `number[]`), avoiding a `number[]` -> `Vec<f64>` conversion per call. */
export declare function cosineBatch(
  query: Float32Array,
  docsFlat: Float32Array,
  dim: number,
): Float64Array;

/** Tokenize text into lowercase alphanumeric terms for BM25 scoring. */
export declare function tokenize(text: string): string[];

/** BM25 contribution of one query term to one document (k1=1.2, b=0.75). */
export declare function bm25Score(
  tf: number,
  docLen: number,
  avgDocLen: number,
  docFreq: number,
  docCount: number,
): number;

/** LCS length of two INTERNED token-id sequences, in one crossing for the whole pair — the inner
 *  loop of ROUGE-L stage-1 citation filtering. Interning stays on the TS side so one transcript is
 *  prepared once and reused across chunks; only the length crosses back, with the F1 arithmetic in
 *  TypeScript. A negative id in `a` marks a token absent from `b` and never matches. */
export declare function rougeLLcs(a: Int32Array, b: Int32Array): number;

/** A configured folder pinned by the server: `dir` is its real directory (absolute, a strict ancestor
 *  of the path opened), `dev` / `ino` its identity when pinned (`statSync(dir, { bigint: true })`).
 *  The safe open fstats `dir` right after opening it and refuses a different directory. */
export interface PinnedDir {
  dir: string;
  dev: bigint;
  ino: bigint;
}

/** True on a native module whose safe-open checks a {@link PinnedDir}; undefined on an older binary
 *  (which ignores the extra argument) and on the pure-JS fallback. */
export declare const SAFE_IO_PINNED_DIR: true | undefined;

/** True on a native module whose safe write primitives (`safeWriteNoteAtomic`, `safeWriteNoteExclusive`)
 *  check a {@link PinnedDir}; undefined on an older binary, which would ignore the pin and write the
 *  rerouted pinned path with no identity check, and on the pure-JS fallback. The server refuses a write through a pin without it. */
export declare const SAFE_IO_PINNED_WRITE: true | undefined;

/** True on a native module whose safe write primitives create the missing folders below a pinned folder
 *  (the `createDirs` argument) inside the verified walk. Undefined on an older binary, which would ignore
 *  the argument, and on the pure-JS fallback. The server refuses a write that creates folders under a pin without it. */
export declare const SAFE_IO_PINNED_MKDIR: true | undefined;

/** THE-272: symlink-safe, TOCTOU-free note read — opens following no symlink in any path component,
 *  rejects a non-regular or hard-linked file, returns the bytes. With `pinned`, also refuses a pinned
 *  directory replaced since it was pinned. Present only on the native module (undefined on the
 *  pure-JS fallback). */
export declare function safeReadNote(abs: string, pinned?: PinnedDir): Buffer;

/** Same checked read, returning no bytes above maxBytes. Requires a current Unix native binary. */
export declare function safeReadNoteBounded(
  abs: string,
  maxBytes: number,
  pinned?: PinnedDir,
): Buffer | null | undefined;

/** Linux-only process-lifetime advisory lease on an existing vault directory. */
export declare const holdManagedVaultLease: ((abs: string) => void) | undefined;

/** Linux-only check of the current directory against the held lease. */
export declare const managedVaultLeaseMatches: ((abs: string) => boolean) | undefined;

/** THE-272: symlink-safe atomic note write (randomized O_EXCL|O_NOFOLLOW temp + rename, no symlink
 *  followed in any component). The parent directory must exist. With `pinned`, the pinned directory
 *  must still be the directory it was pinned as. Native module only. */
export declare function safeWriteNoteAtomic(
  abs: string,
  data: Buffer,
  pinned: PinnedDir | undefined,
  createDirs?: boolean,
): void;

/** Symlink-safe atomic note write that REFUSES to replace an existing target: the same safe open and
 *  randomized temp as {@link safeWriteNoteAtomic}, with a no-replace final rename (Linux
 *  `renameat2(RENAME_NOREPLACE)`, macOS `renameatx_np(RENAME_EXCL)`, else `linkat` + `unlinkat`),
 *  closing the check-then-rename race an `overwrite: false` caller otherwise loses. An existing
 *  target throws an error whose message starts with `exists:`. With `pinned`, the pinned directory is
 *  verified as for {@link safeWriteNoteAtomic}. Unix native module only. */
export declare function safeWriteNoteExclusive(
  abs: string,
  data: Buffer,
  pinned: PinnedDir | undefined,
  createDirs?: boolean,
): void;

/** Symlink-safe no-replace rename of `fromAbs` onto `toAbs` (each parent opened following no symlink
 *  in any component). Moves a note into `.trash/` and back without a planted symlink redirecting
 *  either leg. An existing target throws an error whose message starts with `exists:`. Each leg takes
 *  an optional {@link PinnedDir}. Unix native module only. */
export declare function safeRenameNoReplace(
  fromAbs: string,
  toAbs: string,
  fromPinned?: PinnedDir,
  toPinned?: PinnedDir,
): void;

/** Symlink-safe unlink of the leaf `abs`: the parent is opened following no symlink in any component
 *  (with `pinned`, the pinned directory must still be the directory it was pinned as), then the leaf
 *  is removed on that verified directory, so a retarget after the caller's check cannot redirect it.
 *  Resolves true when the leaf was removed, false when it was already absent; a directory is an
 *  error. Unix native module only (undefined on an older binary and on the pure-JS fallback). */
export declare function safeUnlink(abs: string, pinned?: PinnedDir): boolean;

/** Symlink-safe removal of the EMPTY directory `abs`: the parent is opened as for `safeUnlink`, then the
 *  directory is removed on that verified fd. A non-empty or missing directory throws. Unix native module
 *  only (undefined on an older binary and on the pure-JS fallback). */
export declare function safeRmdir(abs: string, pinned?: PinnedDir): void;

/** One flag per path, in order: true for an online-only cloud file (an iCloud dataless file, a
 *  OneDrive Files On-Demand placeholder), which a read would make the sync client download. One call
 *  for a whole walk. Reads metadata only and opens none of the files; a path that cannot be examined
 *  is reported false. Always false on Linux and on the pure-JS fallback, which has no signal to read
 *  (see {@link CLOUD_PLACEHOLDER_DETECTION}). */
export declare function cloudPlaceholders(paths: string[]): boolean[];

/** True on a compiled native module whose {@link cloudPlaceholders} reads the placeholder bits;
 *  undefined on an older binary and on the pure-JS fallback, where every path is reported false. */
export declare const CLOUD_PLACEHOLDER_DETECTION: true | undefined;
/** True when the compiled native binary is active; false when on the pure-JS fallback. */
export declare const nativeLoaded: boolean;

/** Host napi package triple (e.g. `"linux-x64-musl"`), or null on an unmapped platform. */
export declare function hostTriple(): string | null;

/** True when the host uses musl libc (Alpine); false on glibc or a non-linux platform. */
export declare function isMusl(): boolean;
