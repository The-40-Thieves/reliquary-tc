// Obsidian's config folder can carry another name (always a top-level dot-folder), a vault can hold
// several, and any of them can be a link to an ordinary folder. This is what the hard default-deny
// (acl.ts) asks about a vault beyond the fixed names. Design: docs/design/acl-folder-rules.md.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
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
/** What a plugin folder holds. A plugin is what the deny protects, so one is a marker by itself. */
const PLUGIN_MARKERS = ["manifest.json", "data.json"];

/** How long one look at the disk answers for. It bounds both the cost of a scan over many paths and
 *  the time a folder that has just become a config folder can stay unnoticed. */
export const SNAPSHOT_MAX_AGE_MS = 250;

interface DotFolder {
  readonly name: string;
  readonly folded: string;
  /** Denied as a whole: a fixed name, or a folder that holds a marker. */
  readonly control: boolean;
  /** The folded in-vault path a link leads to; null for no link, or one that leads elsewhere. */
  readonly target: string | null;
}
interface Snapshot {
  readonly at: number;
  /** False when the vault root could not be listed: `folders` is then only what was known before. */
  readonly listed: boolean;
  readonly folders: readonly DotFolder[];
}

const fold = (p: string): string => foldPath(p, true);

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

/** The folded in-vault path the link at `abs` leads to, or null. The vault root itself does not
 *  count (denying it would close the vault); a target outside the vault cannot be reached anyway. */
function linkTarget(root: string, abs: string): string | null {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- a top-level entry of the vault root; read-only lstat.
  if (!lstatSync(abs).isSymbolicLink()) return null;
  const rel = relative(realpathSync.native(root), realpathSync.native(abs));
  const outside = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  return rel === "" || outside ? null : fold(rel.split(sep).join("/"));
}

class VaultControlFolders implements ControlFolders {
  private last: Snapshot | undefined;
  constructor(private readonly root: string) {}

  covers(path: string): boolean {
    const p = fold(path);
    const { listed, folders } = this.snapshot();
    if (p.startsWith(".") && this.coversDotPath(path, p, listed, folders)) return true;
    return folders.some(({ target, control }) => {
      if (target === null) return false;
      if (p === target) return control;
      return p.startsWith(`${target}/`) && (control || isMarker(p.slice(target.length + 1)));
    });
  }

  names(): string[] {
    const { listed, folders } = this.snapshot();
    const names = new Set(listed ? [] : ["*"]);
    for (const f of folders) {
      if (!f.control) continue;
      if (!DEFAULT_DENY_ROOTS.includes(f.folded)) names.add(f.folded);
      if (f.target !== null) names.add(f.target);
    }
    return [...names].sort();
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
    let listed = true;
    try {
      // eslint-disable-next-line security/detect-non-literal-fs-filename -- the registered vault root; read-only listing.
      names = readdirSync(this.root).filter((name) => name.startsWith("."));
    } catch {
      listed = false;
      const known = this.last?.folders.map((f) => f.name) ?? [];
      names = [...new Set([...DEFAULT_DENY_ROOTS, ...known])];
    }
    this.last = { at: now, listed, folders: names.map((name) => this.inspect(name)) };
    return this.last;
  }

  private inspect(name: string): DotFolder {
    const abs = join(this.root, name);
    const folded = fold(name);
    let target: string | null;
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
export const controlFoldersOf = (root: string): ControlFolders => new VaultControlFolders(root);
