// Which files are online-only cloud placeholders (an iCloud dataless file, a OneDrive Files
// On-Demand placeholder). Reading one makes the sync client download it, so a background index pass
// asks here first. The answer comes from the native module's one batched metadata call, which opens
// no file. Without the compiled module there is nothing to ask: Node's fs.Stats carries neither
// st_flags nor the Windows file attributes, so every path is reported as not a placeholder and the
// pass reads as it did before.
import { createRequire } from "node:module";
import { join } from "node:path";

/** One flag per absolute path, in order: true for a placeholder a read would download. */
export type PlaceholderDetector = (absPaths: readonly string[]) => boolean[];

/** Paths per native call: one crossing for a whole walk, bounded for a very large vault. */
export const PLACEHOLDER_BATCH = 4096;

/** How a pass that reads notes treats placeholders (IndexVaultArgs, the vault watch). */
export interface PlaceholderOptions {
  /** indexing.cloudPlaceholders. "skip" (the default, also when absent): a placeholder is not read;
   *  indexVault counts it in IndexStats.notes_placeholder_skipped and keeps its stored rows.
   *  "download": no check, every note is read. */
  cloudPlaceholders?: "skip" | "download";
  /** The batched metadata call behind the check; absent -> the native module's. A seam for tests: a
   *  real placeholder needs a sync client. */
  detectPlaceholders?: PlaceholderDetector;
}

type NativeRequire = (specifier: string) => unknown;

// Computed, so the bundler leaves it a runtime require (see search/native.ts).
const NATIVE_PKG = ["@the-40-thieves", "reliquary-tc-native"].join("/");

const none: PlaceholderDetector = (absPaths) => absPaths.map(() => false);

/** `call` over `absPaths` in bounded batches. A batch that throws or answers with the wrong length is
 *  reported as no placeholder: a detection fault must not stop the pass. With `strict` it throws
 *  instead, for a caller that reports the count and must not report a fault as zero. */
function batched(
  call: (paths: string[]) => boolean[],
  absPaths: readonly string[],
  strict = false,
): boolean[] {
  const out: boolean[] = [];
  for (let i = 0; i < absPaths.length; i += PLACEHOLDER_BATCH) {
    const batch = absPaths.slice(i, i + PLACEHOLDER_BATCH);
    let flags: unknown;
    try {
      flags = call(batch);
    } catch {
      flags = undefined;
    }
    const usable = Array.isArray(flags) && flags.length === batch.length;
    if (!usable && strict) throw new Error("the placeholder metadata call failed");
    const answers = usable ? (flags as unknown[]) : [];
    batch.forEach((_, j) => {
      out.push(answers.at(j) === true);
    });
  }
  return out;
}

/**
 * The detector, and whether a compiled module answers it. `compiled: false` means every path is
 * reported as not a placeholder: `RELIQUARY_TC_FORCE_JS_FALLBACK=1`, no native module, a binary that
 * predates the call, or the package's own JS fallback.
 *
 * @internal Exported for unit tests; production code uses the bound exports below.
 */
export function loadPlaceholderDetector(
  env: NodeJS.ProcessEnv = process.env,
  requireFn: NativeRequire = createRequire(import.meta.url),
): { detect: PlaceholderDetector; strict: PlaceholderDetector; compiled: boolean } {
  const off = { detect: none, strict: none, compiled: false };
  if (env.RELIQUARY_TC_FORCE_JS_FALLBACK === "1") return off;
  try {
    const mod = requireFn(NATIVE_PKG) as {
      cloudPlaceholders?: (paths: string[]) => boolean[];
      CLOUD_PLACEHOLDER_DETECTION?: boolean;
    };
    const call = mod.cloudPlaceholders;
    if (mod.CLOUD_PLACEHOLDER_DETECTION === true && typeof call === "function")
      return {
        detect: (absPaths) => batched(call, absPaths),
        strict: (absPaths) => batched(call, absPaths, true),
        compiled: true,
      };
  } catch {
    // no native package: the answer below
  }
  return off;
}

const loaded = loadPlaceholderDetector();

export const detectCloudPlaceholders: PlaceholderDetector = loaded.detect;

/** The same call, throwing on a fault instead of answering no placeholder. For doctor's count. */
export const detectCloudPlaceholdersStrict: PlaceholderDetector = loaded.strict;

/** True when a compiled module reads the placeholder bits. False on a host where placeholders exist
 *  (macOS, Windows) means they are not detected, and so are read and downloaded. */
export const cloudPlaceholderDetection: boolean = loaded.compiled;

/** True on the platforms that have online-only cloud files at all (macOS, Windows). Elsewhere a
 *  missing detector loses nothing, so nothing warns about it. */
export function hostHasCloudPlaceholders(platform: string): boolean {
  return platform === "darwin" || platform === "win32";
}

/**
 * `rels` without the placeholders, found in one metadata call. For the vault watch: a sync client
 * that evicts a note changes the file, and reading it then would download it straight back. A
 * placeholder is neither an upsert nor a delete; what the index holds for it stays until the file is
 * local again.
 */
export function withoutPlaceholders(
  root: string,
  rels: readonly string[],
  detect: PlaceholderDetector = detectCloudPlaceholders,
): string[] {
  const flags = detect(rels.map((rel) => join(root, rel)));
  return rels.filter((_, i) => flags.at(i) !== true);
}
