// Obsidian's config folder can carry another name (always a top-level dot-folder), a vault can hold
// several, and any of them can be a link to an ordinary folder. This is what the hard default-deny
// (acl.ts) asks about a vault beyond the fixed names. Design: docs/design/acl-folder-rules.md.
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { type ControlFolders, DEFAULT_DENY_ROOTS, foldPath } from "../acl";

/** Files that mark a config folder for plugin discovery: Obsidian writes app.json on first open and
 *  community-plugins.json when a community plugin is enabled. */
export const CONFIG_MARKERS: readonly string[] = ["app.json", "community-plugins.json"];
/** The deny is wider than discovery: any other file only a config folder holds counts too. */
const DENY_MARKERS = [
  ...CONFIG_MARKERS,
  "core-plugins.json",
  "appearance.json",
  "workspace.json",
  "workspace-mobile.json",
];

/** How long one listing of the vault root may be reused, and how old the root's mtime must be for it
 *  to be reused at all: a coarse mtime cannot show a second change made within its own tick. */
const LISTING_MAX_AGE_MS = 1000;
const MTIME_SETTLED_MS = 2000;

interface DotEntry {
  readonly name: string;
  readonly folded: string;
  readonly link: boolean;
}
interface Listing {
  readonly mtimeMs: number;
  readonly readAt: number;
  readonly entries: readonly DotEntry[];
}

const fold = (p: string): string => foldPath(p, true);
const under = (path: string, folder: string): boolean =>
  path === folder || path.startsWith(`${folder}/`);

/** The entry is not there. Every other failure means "cannot tell", which counts as present. */
const isAbsent = (e: unknown): boolean => {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

function present(abs: string): boolean {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- a fixed marker name under a top-level folder of the vault root; read-only lstat.
    lstatSync(abs);
    return true;
  } catch (e) {
    return !isAbsent(e);
  }
}

/** Does a plugin live in `dir`/plugins? It is what the deny protects, so it counts by itself. */
function holdsPlugin(dir: string): boolean {
  const plugins = join(dir, "plugins");
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the plugins folder of a top-level folder of the vault root; read-only listing.
    return readdirSync(plugins).some(
      (id) =>
        present(join(plugins, id, "manifest.json")) || present(join(plugins, id, "data.json")),
    );
  } catch (e) {
    return !isAbsent(e);
  }
}

const isConfigFolder = (dir: string): boolean =>
  DENY_MARKERS.some((m) => present(join(dir, m))) || holdsPlugin(dir);

function listDotEntries(root: string): DotEntry[] {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- root is the registered vault root; read-only listing.
  const names = readdirSync(root).filter((name) => name.startsWith("."));
  return names.map((name) => {
    let link = false;
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- an entry the vault root itself listed; read-only lstat.
      link = lstatSync(join(root, name)).isSymbolicLink();
    } catch {
      // Gone since the listing: nothing to follow.
    }
    return { name, folded: fold(name), link };
  });
}

/** The live control folders of the vault at `root`. Ordinary paths cost one stat of the root (plus a
 *  realpath per top-level dot-LINK, which few vaults have); only a dot-path probes markers. */
class VaultControlFolders implements ControlFolders {
  private listing: Listing | undefined;
  constructor(private readonly root: string) {}

  covers(path: string): boolean {
    const p = fold(path);
    const entries = this.entries();
    if (p.startsWith(".")) {
      // Unlistable root: no telling what a dot-folder is, so none is opened.
      if (entries === undefined) return true;
      if (this.isConfigName(path.split("/", 1)[0] ?? "", entries)) return true;
    }
    return this.linkTargets(entries ?? []).some((target) => under(p, target));
  }

  names(): string[] {
    const entries = this.entries();
    if (entries === undefined) return ["*"];
    const renamed = entries.filter(
      (e) => !DEFAULT_DENY_ROOTS.includes(e.folded) && isConfigFolder(join(this.root, e.name)),
    );
    return [...new Set([...renamed.map((e) => e.folded), ...this.linkTargets(entries)])].sort();
  }

  /** `segment` as given, and every entry it equals once case and Unicode form are folded. */
  private isConfigName(segment: string, entries: readonly DotEntry[]): boolean {
    if (segment === "." || segment === "..") return false;
    const folded = fold(segment);
    const same = entries.filter((e) => e.folded === folded).map((e) => e.name);
    return [...new Set([segment, ...same])].some((name) => isConfigFolder(join(this.root, name)));
  }

  /** The in-vault folders the linked control folders really are. The vault root itself is left out
   *  (denying it would close the vault), and a target outside the vault cannot be reached anyway. */
  private linkTargets(entries: readonly DotEntry[]): string[] {
    const out: string[] = [];
    for (const e of entries) {
      if (!e.link) continue;
      const abs = join(this.root, e.name);
      if (!DEFAULT_DENY_ROOTS.includes(e.folded) && !isConfigFolder(abs)) continue;
      try {
        const rel = relative(realpathSync.native(this.root), realpathSync.native(abs));
        if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
          out.push(fold(rel.split(sep).join("/")));
      } catch {
        // A dangling link has no folder behind it.
      }
    }
    return out;
  }

  private entries(): readonly DotEntry[] | undefined {
    try {
      const now = Date.now();
      // The mtime is read before the listing, so a change during the listing is seen next time.
      const { mtimeMs } = statSync(this.root);
      const last = this.listing;
      if (
        last !== undefined &&
        last.mtimeMs === mtimeMs &&
        last.readAt - mtimeMs > MTIME_SETTLED_MS &&
        Math.abs(now - last.readAt) < LISTING_MAX_AGE_MS
      )
        return last.entries;
      this.listing = { mtimeMs, readAt: now, entries: listDotEntries(this.root) };
      return this.listing.entries;
    } catch {
      this.listing = undefined;
      return undefined;
    }
  }
}

export const controlFoldersOf = (root: string): ControlFolders => new VaultControlFolders(root);
