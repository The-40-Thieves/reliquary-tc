---
title: Vault Conventions
description: Set folder rules in SCHEMA.md, choose which violations block a write, and find the notes that already break them.
---

A folder can declare rules for the notes in it: which frontmatter properties are required, which values
and tags are allowed, how files are named, whether a new note whose name nearly repeats an existing one
is flagged, which note types and file types belong there, how notes link
to each other, whether an edit must prove the note was read first, whether notes are archived instead of
deleted, and how serious each violation is.
The rules live in a `SCHEMA.md` file.
A rule set marked `block` refuses a write that would add a violation, and refuses a delete where notes
are archived instead. Every other violation is reported as a warning on the call's result.

<Note>
Severity is an integrity aid for a well-behaved vault. It is not a security boundary: any caller who can
write a `SCHEMA.md` can change or remove its rules, and a folder ACL alone does not stop a caller who writes notes in a folder
from creating a `SCHEMA.md` there. Set `conventions.protectSchemaFiles: true` on the vault to require the `admin:conventions` scope (also granted by `admin:*`, `*` or `admin`)
for every create, edit, delete, move or rename of a `SCHEMA.md`. Blocking stops callers who cannot write a `SCHEMA.md`. The key binds only callers whose token lacks `admin:conventions`; a stdio caller or an `auth.mode: none` caller holds `*`, so it does nothing for them. The folder convention
section of `SECURITY.md` in the repository has the ACL details.
</Note>

## Where the rules live {#where-the-rules-live}

A `SCHEMA.md` carries a `conventions:` block in its frontmatter. A note's rules come from the `SCHEMA.md`
files on its folder chain: the vault root, then each folder down to the note's own folder. Each layer is
merged over the one above it, and the nearest layer wins for each leaf key. A layer with `inherit: false`
cuts off the layers above it.

Every layer should set `version: 1`. A missing version reads as 1. A layer written for a newer version of
the server is ignored, and the server says so.

`get_conventions(path)` lists the rules that apply to a note or folder, with the layer each rule came from.
Call it before you write to a folder.
If the merged rule lists exceed the server's response byte budget, the tool returns `overflow` rather
than presenting incomplete rules. Use `response_format: concise` to omit sources or reduce the rule
lists. This response limit does not change which rules are enforced on writes.

## The rule keys {#the-rule-keys}

Frontmatter rules sit under `conventions.frontmatter`: {/* config-path:ignore */}

| Key | What it does |
| --- | --- |
| `required` | Properties every note in the folder must have. |
| `values` | A map from property to the allowed values. A note's value must be one of them. |
| `types` | Per-type rules, keyed by the note's type. Each type can set its own `required`, `values` and `severity`. |
| `severity` | The level (`warn` or `block`) of a violation, per property. `"*"` is the default for every property. |
| `type_key` | The frontmatter property that names a note's type. Defaults to `type`. |

Tags are matched, not compared as text. In `values.tags` (or `values.tag`):

- `x` matches the tag `x` exactly.
- `x/*` matches any tag nested under `x`, such as `x/y`, but not `x` itself.
- Matching ignores case. A leading `#` and a trailing `/` are dropped from both the rule and the tag.

Severity values are `warn` and `block`, trimmed and lower-cased. Any other value is dropped, and the layer
reports the mistake. `null` removes a severity inherited from a parent layer.

### Type placement {#type-placement}

Use `conventions.placement` to declare folders for a note type: {/* config-path:ignore */}

```yaml
conventions:
  version: 1
  placement:
    types:
      meeting: Meetings/
      research: [Research/, References/]
    severity: block
```

Each folder is a vault-relative path, not a pattern. The folder and its descendants are allowed;
similarly named sibling folders are not. A child layer replaces the folder list for a named type,
or removes it with `null` or `[]`. Placement has its own inherited `severity` (default `warn`,
`null` resets it). Notes with no scalar type are not assessed by this rule. The standard
frontmatter requirements and exclusions still apply. `lint_wiki` reports misplaced notes and
suggests reviewing their destination before moving; it does not move them automatically.

### What a folder may hold {#what-a-folder-may-hold}

Two more keys under `conventions.placement` describe the folder the layer sits in: {/* config-path:ignore */}

```yaml
conventions:
  version: 1
  placement:
    allowed_types: [meeting, decision]
    file_types: [md, canvas]
    severity: block
```

| Key | What it does |
| --- | --- |
| `allowed_types` | The note types the folder accepts. A note whose type is not listed breaks the rule (`type_not_allowed_here`). A note with no scalar type is not assessed; add `required: [type]` to demand one. |
| `file_types` | The file extensions the folder accepts, without the dot, in any case. A file with another extension breaks the rule (`file_type_not_allowed`). |

Both lists are inherited by the folders below. A child layer replaces a list, or removes it with `null`
or `[]`. They share the `severity` of `placement`.

`file_types` is checked on notes only, which is every write the note tools make. A folder whose list
leaves out `md` therefore refuses or flags notes. Attachments, canvases and other files are written by
tools that are not checked, and `lint_wiki` does not sweep them.

### File names {#file-names}

Use `conventions.filenames` to say how the notes in a folder are named: {/* config-path:ignore */}

```yaml
conventions:
  version: 1
  filenames:
    pattern: '^\d{4}-\d{2}-\d{2} [a-z0-9-]+\.md$'
    unique: true
    near_duplicate: true
    severity:
      pattern: block
      unique: warn
```

| Key | What it does |
| --- | --- |
| `pattern` | One pattern, or a list. The whole file name, extension included, must match at least one (`filename_pattern`). |
| `unique` | `true` means no other note in the vault may have the same name (`filename_not_unique`). Names are compared without `.md`, ignoring case, as links resolve them. |
| `near_duplicate` | `true` means creating a note whose name closely matches the name of an existing note is reported (`filename_near_duplicate`). Always a warning. See [near-duplicate names](#near-duplicate-names). |
| `severity` | `warn` or `block` for `pattern` and `unique`, or a map with `pattern`, `unique` and `"*"`. Defaults to `warn`. `near_duplicate` takes no level. |

A child layer replaces `pattern`, or removes it with `null` or `[]`. `unique: false` and
`near_duplicate: false` turn those rules off for a folder. `SCHEMA.md` itself is never judged.

A pattern uses a subset of regular-expression syntax, written in single quotes so YAML leaves the
backslashes alone:

- literal characters, and `.` for any character;
- `\d`, `\w`, `\s` and their negations `\D`, `\W`, `\S`; a backslash before punctuation makes it literal (`\.`);
- classes such as `[a-z0-9_]` and `[^ :]`;
- one quantifier per item: `?`, `*`, `+`, `{n}`, `{n,}` or `{n,m}`.

`^` at the start and `$` at the end are accepted and change nothing: the whole name must match either way.
Matching is case-sensitive and counts characters, not bytes. Groups, alternation (`|`), back-references,
look-around and lazy quantifiers are not read. Write a list of patterns where you would use `|`. The server
matches these patterns itself in time proportional to the name, so no pattern can stall a write. A pattern
it cannot read is dropped and reported as a file warning, and the rest of the layer still applies.

The unique rule compares a note with the notes the caller may read, so a name held only by a note the
caller cannot see is not reported. The rule lists the vault's notes once per call that needs it, which
costs time on a large vault. A move keeps its own name: the note is not compared with the place it left.
A copy that keeps the name creates a second note of that name, and breaks the rule.

#### Near-duplicate names {#near-duplicate-names}

`near_duplicate: true` asks that a note created in the folder is flagged when a note with a closely
matching name already exists anywhere in the vault, so the existing note can be extended instead of
duplicated (GH #1331). The rule only warns. The match is a heuristic, so the write always lands, and
the warning (`filename_near_duplicate`) names the matching notes in `values`. There is no `block` level:
`severity: block` on the group does not apply to it, and a level named for `near_duplicate` in the
`severity` map is dropped with a file warning.

Two names closely match when they are equal after these steps, and only these:

1. the `.md` extension is dropped;
2. the name is Unicode NFC-normalised and lower-cased;
3. every whitespace, separator and punctuation character is removed: spaces, hyphens, underscores,
   dots, commas, brackets, quotes and the rest of the Unicode punctuation and separator classes.

Letters, digits, combining marks and symbols such as `+` are compared as written. There is no fuzzy
score and no edit distance. `Project Plan`, `project plan`, `project-plan`, `Project_Plan` and
`ProjectPlan` all match each other. `Project Plans`, `Project Plan 2` and `Plan Project` match none of
them. A name made only of removed characters matches nothing.

- **An equal name is not this rule's.** Two notes with the same name as written are what `unique`
  reports, and this rule stays silent whether or not `unique` is set. Where `unique` is set, a name
  that differs by case alone is also left to it, because `unique` compares names without case. One pair
  of notes never gets both warnings.
- **Only creating a note is judged**: a create by any checked tool, and a move, rename or copy to a
  path where no note was. An overwrite, an upsert over an existing note and every edit of a note that
  was already there are not judged, so a note that has a near duplicate can be edited without the
  warning repeating.
- **A move is not compared with the place it left**, as for `unique`. A copy's source stays, so a copy
  under a closely matching new name is flagged against its own source.
- **Only notes the caller may read are compared.** A note the caller cannot read is never the reason
  for a warning and is not counted in one. The result is the same as if that note did not exist.
  A caller who may write the new note but not read it gets no verdict, as for `unique`.
- The rule shares the one listing of the vault's notes that `unique` and the link rules use, so it costs
  no extra walk in a call that already needs one.

`lint_wiki` reports nothing for this rule: it is about a call, and the sweep sees notes at rest.

### Links {#links}

Use `conventions.links` to say how the notes in a folder link to other notes: {/* config-path:ignore */}

```yaml
conventions:
  version: 1
  links:
    style: wikilink
    dangling: false
    parent: true
    severity:
      dangling: block
      "*": warn
```

| Key | What it does |
| --- | --- |
| `style` | `wikilink` means a link to another note must be a wikilink. A Markdown link to a note or a Markdown embed of one, such as `[text](note.md)` or `![text](note.md)`, breaks the rule (`link_not_wikilink`). |
| `dangling` | `false` means every link to a note must resolve to a note (`link_dangling`). |
| `parent` | `true` means every note needs a parent link (`link_parent_missing`): a link in its `up` or `parent` property, or a link to its folder's index note. A list of property names replaces `up` and `parent`. |
| `severity` | `warn` or `block` for every link rule, or a map with `style`, `dangling`, `parent` and `"*"`. Defaults to `warn`. |

A child layer replaces a rule or removes it: `style: null`, `dangling: true`, and `parent: false` or `[]`.

The rules judge links in the note's body and in its properties. A link to a note is an internal link whose
target has no file extension or ends in `.md`. These are never judged:

- an external URL such as `https://example.com` or `mailto:`, and an anchor in the same note (`[top](#top)`);
- a link or embed of an attachment, which is any target with another extension (`![[diagram.png]]`,
  `[spec](spec.pdf)`), whether or not the file exists;
- a link inside a fenced code block or inline code.

A folder's index note is the note named like its folder (`Projects/Projects.md`), or `index.md` or `README.md` {/* config-path:ignore */}
in it, in any case. An index note needs no parent link itself. A link in a parent property counts even when its
target does not exist; `dangling: false` covers that. An attachment in a parent property is not a parent link.

`dangling` and the index-note half of `parent` resolve a link the way Obsidian does, by path or by note name,
over the notes the caller may read. A link to a note the caller cannot read is reported exactly like a link to
a note that does not exist, so neither a warning nor a refused write reveals a hidden note. The two rules
list the vault's notes once per call that needs them, which costs time on a large vault. `style` needs no
listing. A note may link to itself, and in one `bulk_create_notes` call a note may link to a note created
earlier in the same call, but not to one created later.

Each warning of `style` and `dangling` names one link target in `values`. That target is the identity of the
violation: an edit that keeps a bad link passes a `block` rule, and an edit that adds a link to a different bad
target is refused. `parent` has one violation per note.

Not checked yet: whether an index note lists every note in its folder, and what a rename does to links and
aliases. `move_note` already rewrites the links that point at a moved note.

### Read before edit {#read-before-edit}

Use `conventions.edits` to require that an edit of an existing note proves the caller read it: {/* config-path:ignore */}

```yaml
conventions:
  version: 1
  edits:
    require_prev_hash: true
    severity: block
```

| Key | What it does |
| --- | --- |
| `require_prev_hash` | `true` means an edit of a note that already exists must carry that note's `content_hash` as `prev_hash`, the compare-and-swap input the write tools already take. An edit without it breaks the rule (`edit_without_prev_hash`). |
| `severity` | `warn` or `block`, or a map with `require_prev_hash` and `"*"`. Defaults to `warn`. |

A child layer turns the rule off with `require_prev_hash: false` or `null`.

The hash comes from reading the note: `read_note` returns `content_hash`, and so does every write's result.
With the rule at `warn`, an edit without `prev_hash` lands and carries the warning. At `block` it is refused
with `convention_blocked`, and the message says to read the note and pass its hash. A `prev_hash` that is
supplied but stale is the `concurrent_modification` error it always was; this rule only judges a missing one.

What counts as an edit:

- **A change to the content of an existing note counts**: an overwrite or upsert by `write_note`,
  `append_note`, `patch_note`, `update_frontmatter`, `add_tag`, `remove_tag`, the table tools, the
  active-file tools and `commit_wiki_page`. Each of these takes `prev_hash`. `commit_wiki_page` always
  carries one for a page it overwrites and for every note it patches, so it always passes.
- **Creating a note never counts**, whichever tool creates it.
- **A move, a rename, a copy and a delete do not count**, including a move or copy that replaces an
  existing destination. The links that a move rewrites in other notes do not count either.
- **Some edit tools take no `prev_hash`**: `update_task`, `append_to_periodic_note`, `bulk_set_property`,
  `bulk_create_notes` in `overwrite` or `upsert` mode over an existing note, and `execute_template` over
  an existing target. They cannot carry the proof. At `warn` their edit lands with the warning. At `block`
  it is refused, and the message names the tools that take a hash: read the note, then make the edit with
  one of those. The bulk tools refuse one item at a time, as they do for every other rule.
  `execute_template` hands the write to the Templater plugin, which the server cannot refuse, so it
  reports the violation at its level on a write that went ahead.
- **`restore_note` is never refused**, as for every other rule. Without `prev_hash` it reports the
  violation as a warning.

The rule reads nothing of the note. It asks only whether the note existed before the call and whether the
call's `prev_hash` matched. A caller who may write a note but not read it is exempt: such a caller cannot
supply a `prev_hash` at all, so the rule neither warns nor refuses their edit, and they learn nothing about
the note's content. `SCHEMA.md` itself is never judged.

`lint_wiki` reports nothing for this rule: it is about a call, and the sweep sees notes at rest.

### Archive instead of delete {#archive-instead-of-delete}

Use `conventions.deletes` to say that the notes in a folder are archived, not deleted (GH #1331): {/* config-path:ignore */}

```yaml
conventions:
  version: 1
  deletes:
    archive_to: Archive/projects
    severity: block
```

| Key | What it does |
| --- | --- |
| `archive_to` | The folder a note is moved to instead of being deleted. The path is relative to the vault root, not to the folder of the `SCHEMA.md`. A delete of a note under the layer breaks the rule (`delete_not_archived`). A folder whose name the server would refuse to create (a `:`, a trailing dot or space, a reserved Windows name, a character that cannot live in a wikilink) is ignored with a warning. |
| `severity` | `warn` or `block`, or a map with `archive_to` and `"*"`. Defaults to `warn`. |

A child layer turns the rule off with `archive_to: false` or `null`.

The rule judges `delete_note` and `delete_active_file`, for a trash delete and a permanent one alike.
No tool deletes notes in bulk, so those two are every delete there is.

- **At `block` the delete is refused with `convention_blocked` before any confirmation is asked for.**
  Nobody is asked to approve a delete that would then be refused. The message and the violation name the
  move to make: `move_note` from the note to the same file name in the archive folder. Nothing is moved
  for you, and the delete tools do nothing they did not do before.
- **At `warn` the delete goes ahead as it always did**: it asks for confirmation, and the result of the
  confirmed delete carries the warning with the same move in it.
- **The rule does not replace the confirmation and cannot be waived by the caller.** A delete that the
  rule allows still needs the human confirmation every delete needs. To delete a note the rule covers,
  change the layer.
- **A note already inside the archive folder is not judged**, so the archive itself can be pruned, with
  confirmation, when the layer that sets the rule also covers it.
- **Only a caller who may delete the note gets a verdict.** A caller whose ACL does not allow the delete
  is refused by the ACL as before and learns nothing about the rule. A layer the caller cannot read is
  not applied, as for every other rule.

The rule reads nothing of the note and does not ask whether it exists, so a refusal says only what the
layer itself says. `SCHEMA.md` itself is never judged. The move is an ordinary `move_note`: it is judged
against the archive folder's own rules, and it rewrites the links that point at the note.

`lint_wiki` reports nothing for this rule: it is about a call, and the sweep sees notes at rest.

### Worked example: a child folder relaxes its parent {#worked-example-a-child-folder-relaxes-its-parent}

The vault root `SCHEMA.md` sets the rules for the whole vault:

```yaml
---
conventions:
  version: 1
  frontmatter:
    required: [type, status]
    values:
      status: [draft, current, archived]
      tags: [project, area/*]
    severity:
      status: block
    types:
      meeting:
        required: [date]
        severity:
          date: block
---
```

A child `SCHEMA.md` in `meetings/` relaxes the `status` rule for that folder only:

```yaml
---
conventions:
  version: 1
  frontmatter:
    severity:
      status: warn
---
```

A `status` value outside the list is a warning in `meetings/`, and still a block everywhere else. The
`date` rule for meetings is unchanged: it is a `block` the child did not name.

## Severity precedence {#severity-precedence}

For a violation of property `p` on a note of type `t`, the first level that is set wins:

1. `types[t].severity[p]`
2. `severity[p]`
3. `types[t].severity["*"]`
4. `severity["*"]`
5. `warn`

A consequence catches people out. A parent's `types.X.severity.p: block` beats a child's `severity["*"]: warn`,
because the parent's named key is higher in the list. A child's `"*"` never relaxes a named parent block.

To relax a block, the child names the same key at the same level, or sets it to `null`. In the example above,
a child that wants meeting notes without a date to pass writes `types: { meeting: { severity: { date: warn } } }`
or `types: { meeting: { severity: { date: null } } }`. With `null`, the effective `"*"` applies (type-level first,
then global, from any layer), falling back to `warn`.

## What blocks {#what-blocks}

Only a violation that the write itself adds can block. A violation is identified by its code, its property and
its value; the note's type is not part of the identity. So:

- **A partial fix always passes.** Removing one of several violations never blocks, even when the rest remain.
- **A new note counts in full.** Every blocking violation on it is a violation the write adds.
- **An existing note the caller cannot read is judged as new.** The verdict depends only on the bytes the
  caller sends, so it never reveals the old content.
- **An existing note over the read bound (1 MiB) is judged as new** for the same reason: its old bytes are not read.
  Any edit to it that leaves a block violation is refused, and `lint_wiki` skips such notes.
- **An existing note with broken YAML** has only the global `required` list as its baseline, because its type cannot
  be read, so a fix that adds those properties passes.
- **A rename in place passes** for the frontmatter rules, even when the note already breaks one: its baseline is itself.
- **File-name and folder rules follow the same baseline.** Editing a note whose name already breaks a
  `block` rule passes, and so does moving it to another folder under the same rule with its name unchanged.
  Creating a note with such a name, or renaming any note to one (also from another name that broke the rule),
  is refused.
- **Link rules are identified by the link target.** Editing a note that already has a bad link passes. Adding
  a link to another bad target is refused, and so is moving or copying a note with bad links into a folder
  whose `block` rule its source folder did not have.
- **A missing `prev_hash` is a violation of the call, not of the note.** No note has it before the write, so
  under `edits.require_prev_hash` at `block` every edit of an existing note without a hash adds it and is refused. {/* config-path:ignore */}
- **A delete where notes are archived is a violation of the call too.** Under `deletes.archive_to` at `block` {/* config-path:ignore */}
  every delete of a note the rule covers is refused, whatever the note holds.
- **A near-duplicate name never blocks.** `filenames.near_duplicate` has no `block` level: the note is {/* config-path:ignore */}
  created and the result carries the warning.

### Moves and copies {#moves-and-copies}

A move or copy is judged against its destination. The note's violations in its source folder are the baseline:
a violation that was already a blocking violation under the source folder's rules does not count again; one that was
only a warning there does.

- A rename within a folder passes, unless the new name itself breaks a `block` file-name rule.
- Moving a note into a stricter folder can be refused, if the note breaks a `block` rule there that it did not break
  where it was.
- A copy or move that overwrites an existing destination uses the source as the baseline, not the note it replaces.
- A source the caller cannot read is never blocked, so the verdict never reveals its frontmatter.
- A source the caller can read is judged whatever its size: the bytes being written are judged against the source's
  rules.

### Bulk tools {#bulk-tools}

- `bulk_create_notes`, `bulk_set_property` and similar bulk writes fail one item at a time. A blocked item has its
  error in its own `results[i].error`, and the other items are written. `stop_on_first_error` stops the batch at the
  first failure, as it does for any other error.
- `bulk_move_notes` refuses the whole batch. A real run with one refused row moves nothing.
- `bulk_move_notes` with `dry_run: true` writes nothing. Each row that a real run would refuse carries a
  `would_block` entry with the `convention_blocked` error.

### Warn-only writes {#warn-only-writes}

`restore_note`, which restores a snapshot, reports violations as warnings and never refuses, even when the snapshot
breaks a `block` rule.

Backlink rewrites are neither checked nor reported. `move_note` and `bulk_move_notes` rewrite the links in other
notes, and those notes are not judged. The moved note itself is judged.

### Never gated {#never-gated}

These never refuse a write: `rewrite_link`, `prune_hub_links`, `move_attachment`, `delete_attachment`, memory and
reflect notes, and writes made outside a tool call, such as background sweeps and the command line. A write is checked
only when its tool declares the `conventions` field in its output. `rewrite_link`, `prune_hub_links`,
`move_attachment` and `delete_attachment` do not.

`delete_note` and `delete_active_file` are judged by one rule only, [archive instead of delete](#archive-instead-of-delete).
No other rule looks at a delete, and in a folder without that rule they behave as they did before it existed.

Writes that are checked include `write_note`, `append_note`, `patch_note`, `move_note`, `copy_note`,
`update_frontmatter`, `add_tag`, `remove_tag`, `commit_wiki_page` and the periodic-note and template tools.

## The `convention_blocked` error {#the-conventionblocked-error}

A refused write returns the error code `convention_blocked`. Nothing is written. A delete refused by
[archive instead of delete](#archive-instead-of-delete) returns the same code: nothing is deleted, and its
recovery path is the `move_note` its message names.

- `retryable` is `false`. Resending the same content is refused again.
- `details` has `path`, `violations` (each with its property, code, allowed values and source layer, capped at the
  warning limit) and `violations_omitted` (how many more were cut).
- The recovery path is `get_conventions(path)`. It shows the rules that apply. Fix the content so it no longer adds
  the violation, then send the write again.

A write that only fixes an existing violation is never refused.

## Fail-open behaviour {#fail-open-behaviour}

The check is advisory when something goes wrong. A write is never refused because the check itself failed.

- **A bad entry** (a severity that is not `warn` or `block`, or a value the parser cannot use) is dropped, and the rest
  of the layer still applies. Its problems are reported as file warnings: in `get_conventions` and in `lint_wiki`'s
  `conventions_file` proposals. On a write result they appear only for a `SCHEMA.md` that the call wrote, or for a
  layer that a judged note broke.
- **An unreadable layer** is not applied, and its problems are not reported to the caller.
- **A check that throws** lets the write go ahead. The fault is reported to the server's internal-error handler. If
  the post-write check throws, the write's result has no `conventions` field. If the gate itself faults, the write
  fails open and the annotate step still runs, so the result can carry a `block` warning for a write that went ahead.

## Reading the results {#reading-the-results}

A successful write's result can carry `conventions.warnings`. {/* config-path:ignore */} Each warning has a `level` of `warn` or `block`.
A `block` entry on a write that succeeded means the violation is marked `block` but the write was allowed. That
happens when the note already had the violation and the write did not add it; when a move's source is a note the
caller cannot read; for `restore_note`; and when a gate fault failed open.

To find violations across a folder, run `lint_wiki` with `checks: ["conventions"]`. Each note with a violation gets
a `conventions` proposal. A note whose name or folder breaks a rule gets a proposal to rename or move it with
`move_note`; nothing is renamed automatically. A note that breaks a link rule gets a proposal to fix its links
with `patch_note`; no link is rewritten automatically. Proposals for notes with a blocking violation come first, and their `detail` says how many
violations are blocking, for example `2 folder convention(s) broken (1 blocking): ...`. A layer with problems gets a
separate `conventions_file` proposal. Run it with `checks: ["conventions_file"]` if you want only the layer problems.
