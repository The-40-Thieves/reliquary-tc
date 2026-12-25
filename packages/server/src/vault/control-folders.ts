// Obsidian's config folder can carry another name (always a top-level dot-folder), a vault can hold
// several, and any of them can be a link to an ordinary folder. This is what the hard default-deny
// (acl.ts) asks about a vault beyond the fixed names. Design: docs/design/acl-folder-rules.md.
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { err } from "@the-40-thieves/reliquary-tc-shared";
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
  "workspaces.json",
  "bookmarks.json",
];
/** What a plugin folder holds. A plugin is what the deny protects, so one is a marker by itself. */
const PLUGIN_MARKERS = ["manifest.json", "data.json"];

/** How long one look at the disk answers for. It bounds both the cost of a scan over many paths and
 *  the time a folder that has just become a config folder can stay unnoticed. */
export const SNAPSHOT_MAX_AGE_MS = 250;

/** An in-vault path: `folded` is for comparing, `onDisk` is the spelling the filesystem knows. */
interface FolderPath {
  readonly onDisk: string;
  readonly folded: string;
}
interface DotFolder {
  readonly name: string;
  readonly folded: string;
  /** Denied as a whole: a fixed name, or a folder that holds a marker. */
  readonly control: boolean;
  /** Where in the vault a link leads; null for no link, or one that leads elsewhere. */
  readonly target: FolderPath | null;
}
interface Snapshot {
  readonly at: number;
  /** Is `folders` this look's own listing? If not: "stale" is an earlier one, "none" is no listing
   *  at all, "gone" is a root that is not there: `folders` is then what was last known. */
  readonly source: "listed" | "stale" | "none" | "gone";
  readonly folders: readonly DotFolder[];
}

/** What `names` adds when the root could not be listed: every dot-folder is then denied, and with no
 *  listing at all every path. Each state needs its own name, since the fingerprint is built on them. */
const NO_LISTING = "**";
const UNKNOWN_NAMES: ReadonlyMap<Snapshot["source"], readonly string[]> = new Map([
  ["listed", []],
  ["gone", [".*"]],
  ["stale", ["*"]],
  ["none", [NO_LISTING]],
]);

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const fold = (p: string): string => foldPath(p, true);

/** The entry is not there. Every other failure means "cannot tell", which counts as present. */
const isAbsent = (e: unknown): boolean => {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
};

/** Is there a file (or a link) at `abs`? A folder does not count: writing `app.json/note.md` creates
 *  one, and that must not close the folder around it. */
function present(abs: string): boolean {
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- a fixed marker name under a top-level folder of the vault root; read-only lstat.
    return !lstatSync(abs).isDirectory();
  } catch (e) {
    return !isAbsent(e);
  }
}

function holdsPlugin(dir: string): boolean {
  const plugins = join(dir, "plugins");
  try {
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- the plugins folder of a top-level folder of the vault root; read-only listing.
    const ids = readdirSync(plugins);
    return ids.some((id) => PLUGIN_MARKERS.some((m) => present(join(plugins, id, m))));
  } catch (e) {
    return !isAbsent(e);
  }
}

const isConfigFolder = (dir: string): boolean =>
  DENY_MARKERS.some((m) => present(join(dir, m))) || holdsPlugin(dir);

/** Is `rest`, a folded path inside a folder, a file that would mark that folder? */
function isMarker(rest: string): boolean {
  if (DENY_MARKERS.includes(rest)) return true;
  const parts = rest.split("/");
  if (parts.length !== 3 || parts[0] !== "plugins" || parts[1] === "") return false;
  return PLUGIN_MARKERS.some((marker) => parts[2] === marker);
}

/** The in-vault path the link at `abs` leads to, or null. The vault root itself does not count
 *  (denying it would close the vault); a target outside the vault cannot be reached anyway. */
function linkTarget(root: string, abs: string): FolderPath | null {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- a top-level entry of the vault root; read-only lstat.
  if (!lstatSync(abs).isSymbolicLink()) return null;
  const rel = relative(realpathSync.native(root), realpathSync.native(abs));
  const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  if (rel === "" || outside) return null;
  const onDisk = rel.split(sep).join("/");
  return { onDisk, folded: fold(onDisk) };
}

export interface VaultFolders extends ControlFolders {
  /** The folders of `names`, spelled as on disk (so two can fold to one name) and in no set order. */
  namesOnDisk(): string[];
}

class VaultControlFolders implements VaultFolders {
  private last: Snapshot | undefined;
  constructor(private readonly root: string) {}

  covers(path: string): boolean {
    const p = fold(path);
    const { source, folders } = this.snapshot();
    // Never listed: any folder could be the target of a link nobody has seen.
    if (source === "none") return true;
    if (p.startsWith(".") && this.coversDotPath(path, p, source === "listed", folders)) return true;
    return folders.some(({ target, control }) => {
      if (target === null) return false;
      const { folded } = target;
      if (p === folded) return control;
      return p.startsWith(`${folded}/`) && (control || isMarker(p.slice(folded.length + 1)));
    });
  }

  names(): string[] {
    return [...new Set(this.namesOnDisk().map(fold))].sort(byCodeUnit);
  }

  namesOnDisk(): string[] {
    const { source, folders } = this.snapshot();
    const names = new Set(UNKNOWN_NAMES.get(source) ?? [NO_LISTING]);
    for (const f of folders) {
      if (!f.control) continue;
      if (!DEFAULT_DENY_ROOTS.includes(f.folded)) names.add(f.name);
      if (f.target !== null) names.add(f.target.onDisk);
    }
    return [...names];
  }

  private coversDotPath(
    path: string,
    folded: string,
    listed: boolean,
    folders: readonly DotFolder[],
  ): boolean {
    // Unlistable root: no telling what a dot-folder is, so none is opened.
    if (!listed) return true;
    const [segment = "", ...rest] = path.split("/");
    if (segment === "." || segment === "..") return false;
    // A marker is denied before it exists: creating one would close the folder to its own writer.
    if (isMarker(fold(rest.join("/")))) return true;
    const name = folded.split("/", 1)[0];
    const known = folders.filter((f) => f.folded === name);
    // An unlisted name is new, or another spelling the filesystem accepts: ask the disk directly.
    return known.length > 0
      ? known.some((f) => f.control)
      : isConfigFolder(join(this.root, segment));
  }

  private snapshot(): Snapshot {
    const now = performance.now();
    if (this.last !== undefined && now - this.last.at < SNAPSHOT_MAX_AGE_MS) return this.last;
    let names: string[];
    let source: Snapshot["source"] = "listed";
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- the registered vault root; read-only listing.
      names = readdirSync(this.root).filter((name) => name.startsWith("."));
    } catch (e) {
      const seen = this.last?.source === "listed" || this.last?.source === "stale";
      source = isAbsent(e) ? "gone" : seen ? "stale" : "none";
      const known = this.last?.folders.map((f) => f.name) ?? [];
      names = [...new Set([...DEFAULT_DENY_ROOTS, ...known])];
    }
    // Rows in the index outlive a root that went away, so what was protected stays protected.
    const kept = source === "gone" ? this.last?.folders : undefined;
    this.last = { at: now, source, folders: kept ?? names.map((name) => this.inspect(name)) };
    return this.last;
  }

  private inspect(name: string): DotFolder {
    const abs = join(this.root, name);
    const folded = fold(name);
    let target: FolderPath | null;
    try {
      target = linkTarget(this.root, abs);
    } catch (e) {
      // Unreadable just now: keep what was known. Absent (or dangling): there is no folder behind it.
      const before = this.last?.folders.find((f) => f.name === name)?.target;
      target = isAbsent(e) ? null : (before ?? null);
    }
    return {
      name,
      folded,
      control: DEFAULT_DENY_ROOTS.includes(folded) || isConfigFolder(abs),
      target,
    };
  }
}

/** The control folders of the vault at `root`, read from disk as they are asked about. */
export const controlFoldersOf = (root: string): VaultFolders => new VaultControlFolders(root);

/**
 * Make the copy of a vault at `root` deny the folders its original denied, which the copy left out.
 * `names` is the original's `namesOnDisk`: a folded name could be that of an unrelated file. A copied
 * database can still hold rows for them, and the copy has neither the link nor the files they were
 * recognized by. Each becomes an empty folder with a marker, reached by a dot-link when it is not a
 * top-level dot-folder itself. Throws when the original could not tell them all.
 */
export function denyInCopy(root: string, names: readonly string[]): void {
  const unknown = new Set([...UNKNOWN_NAMES.values()].flat());
  if (names.some((name) => unknown.has(name)))
    throw err.pathInvalid("the vault root could not be listed, so it cannot be copied safely", {});
  for (const name of names) {
    const dir = join(root, name);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- a folder of the disposable copy, named by the original's own listing.
    mkdirSync(dir, { recursive: true });
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- a fixed marker name in the folder just made.
    writeFileSync(join(dir, "app.json"), "{}");
    if (name.startsWith(".") && !name.includes("/")) continue;
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- a new link in the disposable copy, to the folder just made. The random name cannot be one the vault already uses.
    symlinkSync(dir, join(root, `.left-out-${randomUUID()}`), "junction");
  }
}
