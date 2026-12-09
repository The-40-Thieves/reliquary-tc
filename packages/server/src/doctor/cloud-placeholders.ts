// index.cloud-placeholders: how many notes of each vault are online-only cloud files right now (an
// iCloud dataless file, a OneDrive Files On-Demand placeholder), and whether this host can tell.
//
// The count is taken here, with the metadata call the index pass uses (vault/cloud-placeholders.ts),
// not read from the last pass's stats: those can be stale or absent. The walk stats the files and
// the call reads their metadata; no note is opened, so nothing is downloaded.
import { join } from "node:path";
import { errorMessage } from "../util/errors";
import { hostHasCloudPlaceholders, type PlaceholderDetector } from "../vault/cloud-placeholders";
import { walkVault } from "../vault/paths";
import type { Check, CheckResult } from "./types";

/** One vault's count. `samplePaths` is capped at 5, like every other doctor sample list. */
export interface CloudPlaceholderState {
  vaultId: string;
  /** Notes the index would hold: readable and not excluded. */
  notes: number;
  placeholders: number;
  samplePaths: string[];
  /** Folders the walk could not list and skipped: the count may be low. Absent when none. */
  unlistedDirs?: number;
  /** Set when the vault could not be walked or the metadata call failed: no count for it. */
  error?: string;
}

export interface CloudPlaceholdersView {
  /** indexing.cloudPlaceholders, "skip" when absent. */
  mode: "skip" | "download";
  /** vault/cloud-placeholders.ts `cloudPlaceholderDetection`: a compiled module answers. */
  detection: boolean;
  /** `process.platform`, injected so each platform can be checked under test. */
  platform: string;
  /** Attached only under `--probe`: a default run does not walk the vaults. */
  probe?: () => CloudPlaceholderState[];
}

type Details = Record<string, string | string[]>;

const MEANING =
  'These notes are not indexed or searchable until they are downloaded, or until indexing.cloudPlaceholders is set to "download". A note indexed before it went online-only keeps the content of its last read.';

function undetected(view: CloudPlaceholdersView, details: Details): CheckResult {
  if (!hostHasCloudPlaceholders(view.platform)) {
    return {
      status: "ok",
      summary: `cloud placeholders: ${view.platform} has no online-only file state; nothing to detect`,
      details,
    };
  }
  if (view.mode === "download") {
    return {
      status: "ok",
      summary:
        'cloud placeholders: detection is off, and indexing.cloudPlaceholders is "download": indexing reads every note either way',
      details,
    };
  }
  return {
    status: "warning",
    summary:
      "cloud placeholders: detection is off (the compiled native module is not loaded); indexing reads online-only notes, which downloads them",
    details,
    issues: [
      'online-only cloud files (iCloud, OneDrive Files On-Demand) cannot be told apart from local ones on this host, so indexing.cloudPlaceholders: "skip" has no effect and they cannot be counted',
    ],
    remediation:
      "Install the compiled native module for this platform, or unset RELIQUARY_TC_FORCE_JS_FALLBACK=1 if it is set. A native binary that predates the placeholder call also reports detection as off: update it.",
  };
}

function countLabel(s: CloudPlaceholderState): string {
  if (s.error !== undefined) return `${s.vaultId}=ERROR`;
  const incomplete = s.unlistedDirs !== undefined ? " (incomplete)" : "";
  return `${s.vaultId}=${s.placeholders}/${s.notes}${incomplete}`;
}

/** What stops a vault's count from being trusted: no count at all, or folders left out of it. */
function faultLines(s: CloudPlaceholderState): string[] {
  if (s.error !== undefined) return [`vault ${s.vaultId}: placeholder probe failed: ${s.error}`];
  if (s.unlistedDirs !== undefined)
    return [
      `vault ${s.vaultId}: ${s.unlistedDirs} folder(s) could not be listed, so the count may be low`,
    ];
  return [];
}

function probed(view: CloudPlaceholdersView, states: CloudPlaceholderState[]): CheckResult {
  const details: Details = {
    detection: "on",
    mode: view.mode,
    counts: states.map(countLabel),
  };
  if (states.length === 0)
    return { status: "ok", summary: "cloud placeholders: no vault to inspect", details };
  const faults = states.flatMap(faultLines);
  const holding = states.filter((s) => s.error === undefined && s.placeholders > 0);
  if (holding.length > 0) return found(view.mode, holding, faults, details);
  if (faults.length > 0) {
    return {
      status: "warning",
      summary: `cloud placeholders: the count is missing or incomplete for ${faults.length} vault(s)`,
      details,
      issues: faults,
      remediation:
        "Fix the fault named in `issues` (a vault root or folder the server cannot list, or a failing native module) and run `doctor --probe` again.",
    };
  }
  return {
    status: "ok",
    summary: `cloud placeholders: ${states.length} vault(s) checked, no online-only notes`,
    details,
  };
}

/** The result when at least one vault holds online-only notes: what that means under each mode. */
function found(
  mode: CloudPlaceholdersView["mode"],
  holding: CloudPlaceholderState[],
  faults: string[],
  details: Details,
): CheckResult {
  const total = holding.reduce((n, s) => n + s.placeholders, 0);
  const count = `${total} online-only note(s) across ${holding.length} vault(s)`;
  const lines = holding.map(
    (s) =>
      `vault ${s.vaultId}: ${s.placeholders} of ${s.notes} note(s) are online-only (e.g. ${s.samplePaths.join(", ")})`,
  );
  if (mode === "download") {
    return {
      status: faults.length > 0 ? "warning" : "ok",
      summary: `cloud placeholders: ${count}; indexing.cloudPlaceholders is "download", so the next index pass downloads them`,
      details,
      notes: lines,
      ...(faults.length > 0 ? { issues: faults } : {}),
    };
  }
  return {
    status: "warning",
    summary: `cloud placeholders: ${count}; indexing skips them`,
    details,
    issues: [...faults, ...lines],
    remediation: `${MEANING} Download them in the sync client and run index_vault, or set indexing.cloudPlaceholders: "download" to let indexing download them.`,
  };
}

/**
 * index.cloud-placeholders. A warning at most, never a fail: the server keeps serving what is
 * indexed. Detection off on macOS or Windows warns without a count, because a detector that cannot
 * answer would report none.
 */
export function cloudPlaceholdersCheck(view: CloudPlaceholdersView): Check {
  return {
    id: "index.cloud-placeholders",
    category: "retrieval",
    run: (): CheckResult => {
      if (!view.detection) return undetected(view, { detection: "off", mode: view.mode });
      if (!view.probe) {
        return {
          status: "ok",
          summary:
            "cloud placeholders (not probed): run `doctor --probe` to count online-only notes per vault",
          details: { detection: "on", mode: view.mode, counts: "not probed" },
        };
      }
      return probed(view, view.probe());
    },
  };
}

/**
 * Per-vault placeholder counts behind `doctor --probe`. Walks each root as the index pass does
 * (`.md` files, the read ACL, the Excluded files list) and asks `detect` about the result in one
 * call. A vault whose root cannot be listed, or whose metadata call fails, carries the fault as its
 * `error`; the others still answer. A folder that cannot be listed is counted in `unlistedDirs`.
 */
export function probeCloudPlaceholders(
  vaults: ReadonlyArray<{
    id: string;
    root: string;
    isReadable: (rel: string) => boolean;
    exclusion?: { isExcluded(rel: string): boolean };
  }>,
  detect: PlaceholderDetector,
): CloudPlaceholderState[] {
  return vaults.map(({ id, root, isReadable, exclusion }): CloudPlaceholderState => {
    try {
      const unlisted: string[] = [];
      const onUnlistable = (relDir: string): void => {
        unlisted.push(relDir);
      };
      const rels = walkVault(root, { extensions: [".md"], onUnlistable })
        .filter((e) => isReadable(e.aclRel) && !exclusion?.isExcluded(e.relPath))
        .map((e) => e.relPath);
      if (unlisted.includes("")) throw new Error("the vault root could not be listed");
      const flags = rels.length > 0 ? detect(rels.map((rel) => join(root, rel))) : [];
      if (flags.length !== rels.length)
        throw new Error("the metadata call answered for a different number of files");
      const flagged = rels.filter((_, i) => flags.at(i) === true);
      return {
        vaultId: id,
        notes: rels.length,
        placeholders: flagged.length,
        samplePaths: flagged.slice(0, 5),
        ...(unlisted.length > 0 ? { unlistedDirs: unlisted.length } : {}),
      };
    } catch (e) {
      return { vaultId: id, notes: 0, placeholders: 0, samplePaths: [], error: errorMessage(e) };
    }
  });
}
