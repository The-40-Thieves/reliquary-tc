# ACL: folder rules, glob matching, and the fingerprint cache key

Extracted from inline commentary, 2026-08-21. The code carries the invariants; this note carries the history and evidence.

## Glob-cache memoization: nested Map, not a concatenated key

`globToRegExp` compiles on every call and sits on the per-note ACL hot path. Memoizing the
compiled regex is necessary, but the cache key shape was a deliberate choice, not the obvious one.

The cache is a **nested `Map`**: outer keyed by the exact glob string, inner keyed by the
`caseInsensitive` boolean — not a concatenated string key (e.g. `` `${glob}\0${caseInsensitive}` ``).

Why it matters: `caseInsensitive` changes the compiled `RegExp`'s flags. A cache keyed on the glob
string alone would hand a case-insensitive caller a case-sensitive compile (or vice versa,
depending on call order) — a silent ACL correctness bug, worse than the perf problem the cache
exists to fix.

A concatenated key was considered and rejected. It would work, but it reuses the NUL-sentinel
idea this file already uses for the `**` glob token (see `globToRegExp`) for an unrelated purpose,
and invites exactly the naive-string-key collision class the file's `check:nul` guard exists to
catch. Nesting on the boolean makes collision structurally impossible instead of merely unlikely:
the inner key is never a string, so it can never be misread as part of the glob.

### Bound: `GLOB_CACHE_MAX`

Globs are config-authored (`AclConfigT.rules`/`readPaths`/`writePaths`/`deletePaths`) **except**
for one caller: `audit_provenance`'s `include`/`exclude` tool args (`graph-health-tools.ts`) accept
up to 64 caller-supplied glob strings per call, unbounded across calls over the process lifetime.
An unbounded cache is therefore a real memory-growth vector, not a theoretical one.

The cache caps total entries (1000) and evicts the oldest on overflow. `Map` preserves insertion
order, so this is a cheap FIFO — an LRU is unnecessary because the goal is bounding worst-case
growth from a caller pumping distinct globs, not maximizing hit rate.

## Literal characters in a glob

`*` and `**` and `?` are wildcards. A backslash makes the next character literal (`a\*b` matches only
`a*b`), and `escapeGlob` (`acl.ts`) does that for a folder NAME. Globs the server builds from a folder
name, such as a vault's immutable raw folder, go through it, so a folder called `my*raw` locks that
folder and not every `myXraw`. `[` has no special meaning in this grammar.

## Case-insensitivity and Unicode normalization

Two independent hazards, both handled by normalizing before comparison rather than trusting the
byte/case form a rule was authored in:

- **Case.** On a case-insensitive filesystem a path and its case variants name the *same* file,
  so the folder ACL must match case-insensitively there or a case-variant path slips past a
  whitelist/deny authored in canonical case; on a case-sensitive one case stays significant.
  Which applies is a property of the vault's filesystem, and on NTFS and ext4 casefold of each
  directory, not of `process.platform`. Exact-case matches always apply. When only a
  case-insensitive match fits, a vault's `FolderAcl` asks the directories the path passes through
  (`pathCaseFolding`, which compares the file identity of an entry and its case-flipped name): all
  fold, the folded match applies; all case-sensitive, it does not; mixed, missing or unprobeable,
  the restrictive side wins (rule scopes are the union of both matches, immutable globs apply,
  whitelists do not match). `CASE_INSENSITIVE_FS` remains only the default for an ACL with no
  vault root to ask. The hard-denied control-directory check
  (`isDefaultDenied`) case-folds unconditionally instead — `.obsidian`/`.git`/`.trash` must be
  denied under every case variant regardless of platform, because a mis-cased root could otherwise
  alias the real one on a case-insensitive filesystem. This only ever denies *more*, never exempts,
  so it is safe on a case-sensitive filesystem too; the control-file check stays exact so a
  mis-cased path can never be wrongly opened where case is significant.
- **Control folders with other names.** The fixed list is not enough: Obsidian lets the config
  folder be any top-level dot-folder, and a vault can hold several. `FolderAcl.defaultDenied` adds
  the vault's own (`vault/control-folders.ts`): a top-level dot-folder is denied when it holds a file
  only a config folder holds, or a plugin. The deny recognizes more than plugin discovery does
  (`CONFIG_MARKERS`), so the two can only differ on the safe side. Denying *every* dot-folder was
  rejected because operators whitelist some on purpose, and denying by a `.obsidian` name prefix
  because it misses other names and hits the server's own default trace folder, which shares it.
  - *Live, not resolved at startup.* One look at the root's dot-entries answers for 250 ms
    (`SNAPSHOT_MAX_AGE_MS`), so a folder created later is covered, and a scan over a large vault
    pays for a few looks rather than one per path. An unlisted name is asked about directly.
  - *Fails closed.* An error other than "not there" counts as a marker found. An unlistable root
    denies every dot-folder, and links are then taken from the last listing. With no listing yet,
    every path is denied, since any folder could be the target of a link nobody has seen.
  - *Markers are denied before they exist.* Otherwise a caller that may write `.raw/` could create
    `.raw/app.json` and close the folder to everyone, with the marker itself out of reach. For the
    same reason a *folder* with a marker's name does not count: `write_note` creates parents.
  - *Links.* The ACL judges real paths, so `.obsidian -> settings` would leave `settings/` open. The
    in-vault target of a linked control folder is denied as well. The target `""` (the root) is
    skipped, since it would deny the vault. The control-file grant does not extend to a link's
    target: the owning tools already refuse a linked config folder when they open the file.
    A `session_rerun` sandbox copies no links, so it leaves those targets out, and marks an empty
    folder in their place: its copied database can still hold rows for them.
  - *A target is an ordinary folder,* so a vault walk lists it and the index can hold rows from
    before it was linked. A caller is therefore a restricted reader while one exists
    (`readEnumerationUnrestricted`), link maintenance after a move neither reads nor rewrites notes
    in it, and `git_diff` / `git_stage` refuse a folder above it, which git would take whole.
  - *One answer everywhere.* The probe rides on the per-vault `FolderAcl`, so every vault with a root
    gets one, including a vault added at runtime (`VaultRegistry.onRegister`). `write_attachment`
    also checks without an ACL and asks the same module by root.
  - *Fingerprint.* The answer depends on the disk, so the folders in force are part of
    `FolderAcl.fingerprint`. Without that, a permitted-path set built before the folder became a
    config folder would keep serving its paths. The idempotency binding uses `policyFingerprint`
    instead: a folder appearing elsewhere must not orphan a finished write, and a replay runs the
    path ACL again.
- **Control-file grants.** `.obsidian/bookmarks.json` and `.obsidian/workspaces.json` are
  hard-denied like the rest of the folder. The bookmark tools and the workspace tools open their own
  file with a typed grant (`CONTROL_FILES`): an id with a fixed path, declared in the tool's
  `pathAcl` and passed again by the handler and the read gate. The grant skips the hard-deny step
  only, and only when the *resolved* path is that exact file. The read-only switch, whitelists,
  `strictReadDefault`, immutable folders, rule scopes, symlink resolution and the hard-link refusal
  still apply. It is not an exemption by path, because a path cannot tell who is asking:
  `remove_bookmark` and `delete_note` declare the same operation on the same file. A call that
  passes no grant is refused.
- **Unicode normalization.** macOS stores filenames as NFD while a config/glob authored elsewhere
  is almost always NFC. Without normalizing both sides, an NFC deny/whitelist rule silently fails
  to match its NFD path on disk — a deny that does not deny, or an allow that wrongly denies.
  Normalizing both the glob and the path to NFC (in `globMatch`, `isDefaultDenied`, and once at
  `FolderAcl` construction for the rule globs) makes the ACL decide on the logical name, not its
  byte form.

Residual hardening (hardlink/TOCTOU, which needs non-portable `openat`/`O_NOFOLLOW`)
remains tracked separately; symlink canonicalization landed earlier.

## ACL fingerprint is the security-critical half of the query-cache key

`aclFingerprint` is the *only* thing that keeps caller A's cached retrieval results from reaching
caller B. The read predicate (`readableRel`/`scopesForPath`) is a pure function of the ACL config
plus the caller's granted scopes, so identical `(config, scopes)` provably yield the identical read
set — a shared cache entry is safe. Any difference must yield a different fingerprint (safe, at
worst over-conservative). There is no vault walk, so computing it is cheap on the hot path. The one
input from the disk is the list of the vault's own control folders (above), left out when empty.

Canonicalization is exact: every set (`defaultScopes`, each rule's scopes, the path whitelists, the
caller's scopes) is sorted before hashing, but the **rules array order is preserved** —
`scopesForPath` is last-match-wins, so `[ruleA, ruleB] != [ruleB, ruleA]` under that semantics, and
reordering rules changes the effective ACL and must change the fingerprint.

## One read predicate for every search surface

`readableRel(acl, rel, grantedScopes)` is the single predicate every search, enumeration and graph
surface filters its results with, and it decides exactly what `read_note`/`read_notes` decide: the
hard default-deny roots, the folder whitelist (`readPaths` / `strictReadDefault`), **and** the
path's rule-scopes against the caller's granted scopes. Before it took the scopes, a note under a
rule-scope the caller did not hold was refused by `read_notes` yet still came back from search as a
path, a snippet, a backlink or a count. `grantedScopes` is a required parameter so a new caller
cannot silently skip it. Hidden results are dropped before pagination and before any total.
`readEnumerationUnrestricted(acl, grantedScopes)` follows the same rule: a caller missing a scope
some path declares is treated as restricted (bridge tools that cannot attribute results refuse).

The persisted permitted-path sets and prewarm bundles are keyed by `aclFingerprint`. Widening what
the predicate denies is a change to the predicate, so the fingerprint carries a predicate version:
sets built by an older predicate become unreachable rather than trusted.

`FolderAcl`'s constructor snapshots the incoming config (deep-copies the arrays) before compiling
rules, specifically so the fingerprint and the enforced rules are always computed from the *same*
frozen source — reading a live, since-mutated `cfg` for the fingerprint while the enforced rules
were compiled earlier would move the cache key without moving the ACL it claims to describe, and
two callers could then share an entry computed under a different rule set.

## Index-time and write-time read gating

`makeIndexReadable` resolves the *effective* ACL per vault (per-vault override, falling back to
the root default) — the same resolution the dispatch `aclResolver` performs — so a vault's
`readPaths`/`strictReadDefault` override is honored at **indexing** time, not just at retrieval
time. Closing over the root ACL for every vault previously let a path a vault-override *denies*
still be read, embedded, and sent to the embedding provider: an ingestion-time confidentiality
breach that retrieval-time filtering cannot undo. It also let a restrictive root wrongly block a
path a vault-override permits.

`makeReindexGate` is the runtime counterpart, mirroring the same boot-time resolution for the
index-on-write path. A path can be write-allowed but read-denied (`writePaths` ⊃ `readPaths`); a
write handler passes the write ACL and then calls this hook. Without the read gate, content is
chunked/embedded/shipped despite being read-invisible — the same confidentiality breach as above,
just triggered by a live write instead of the initial index. A denied path routes to `delete`
instead of `write`, so an ACL that newly denies a previously-indexed path also evicts its stale
chunks/vectors rather than stranding them.
