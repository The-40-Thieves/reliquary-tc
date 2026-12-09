---
title: Note attribution
description: Stamp each note an agent creates with who wrote it, keep one verified author per note, and list notes by author with Dataview.
---

When several AI agents write to one vault, you want to see which agent wrote which note, and you
want two agents to stay out of each other's notes. reliquary-tc can do both. Everything on this
page is **off by default**.

The signed [write provenance](/security/write-provenance/) record stays the source of truth. The
stamp described here is a copy of a little of it, written into the note where you and Dataview can
read it.

## Turn it on {#turn-it-on}

```json
{
  "provenance": {
    "stamp": {
      "frontmatter": true,
      "attribution": true,
      "oneAuthorPerNote": true
    }
  }
}
```

- `frontmatter` writes the stamp into each note an agent **creates**.
- `attribution` adds the attribution fields below to that stamp. It needs `frontmatter`.
- `oneAuthorPerNote` turns on the guard. It needs `attribution`.

A note that already exists is never stamped, and no key outside the stamp is ever touched.

## The fields {#the-fields}

All fields sit inside the one stamp key (`obsidian_tc_provenance` unless you set
`provenance.stamp.frontmatterKey`), so they cannot collide with a key you use yourself.

```yaml
obsidian_tc_provenance:
  session: 7f3c0e
  principal: alice
  model_self_reported: claude-sonnet-5-5
  seq: 41
  authored_by: alice
  source_model_claimed: claude-sonnet-5-5
```

| Field | What it holds | How far to trust it |
|---|---|---|
| `authored_by` | The principal that created the note. | **Verified.** Written only when a bearer token proved the principal (`auth.mode: jwt` or `oidc`). |
| `authored_by_unverified` | The caller label the server saw, for example `stdio`. | **Not verified.** Written instead of `authored_by` when nobody proved the caller (stdio, `auth.mode: none`). |
| `source_model_claimed` | The model the client says it is, from the `io.reliquary-tc/provenance` request metadata. | **A claim.** The server cannot verify a model, and a client can send any string. |

`authored_by` and `authored_by_unverified` never appear together. `session`, `principal`,
`model_self_reported` and `seq` are the fields the stamp always had; they are unchanged.

The server does not write a "model verified" field or a separate model version, because it has no
way to check either one. If a field name does not say `claimed` or `unverified`, the server proved
it.

A value the caller puts under the stamp key in a note it is creating is **replaced** by the
server's stamp. A client cannot sign a new note as another principal.

## One author per note {#one-author-per-note}

With `oneAuthorPerNote` on, a mutating tool call is refused when it names a note whose stamp says
`authored_by` a different verified principal than the caller. The refusal is the error
`author_collision`. It happens before anything is written and before any confirmation is asked
for, so no data is lost and no confirmation is spent.

The second agent should write its own note and link to the first one.

What is refused: any tool call that would change or remove the note. That covers writing,
appending, patching, changing frontmatter, moving and deleting. Reading the note and copying
from it are allowed.

What is **never** refused:

- **You.** Edits you make in Obsidian or any other editor do not go through the server.
- **A caller nobody verified.** Over stdio, or with `auth.mode: none`, the server cannot tell
  callers apart, so it refuses none of them. To separate your agents, give each one its own
  bearer token.
- **A note with no stamp**, and a note whose stamp has no verified author.
- **The stamped author itself.**

To release a note, delete the stamp key from its frontmatter. To hand a note to another agent,
change `authored_by` to that agent's principal.

The guard compares principals only. It does not look at `source_model_claimed`: that value is a
claim, and one agent's model string changes from version to version.

### Limits {#limits}

- The guard checks the notes a call **names**. A note that a tool rewrites as a side effect, such
  as a backlink updated by a move, is not checked.
- The check runs just before the write. If two agents create the same new path at the same
  moment, the guard does not see a collision. `writes.requireCas` closes that case for
  `write_note`.
- The stamp is looked for in the first 1 MiB of a note. A larger note is still guarded as long as
  its frontmatter ends within that part. If it does not, or the note is larger than 64 MiB, the
  author cannot be checked and every verified caller is refused, the author included.
- A principal longer than 200 characters, or one holding control characters, is stamped as a
  shortened form followed by `sha256:` and a digest of the whole value, so two long principals
  that start the same are still told apart.
- The stamp is a label in the note. An agent that may edit a note may also edit its stamp, so an
  agent can change the stamp on its own notes and on unstamped notes. That can make the server
  refuse more calls. It can never make the server allow a call the guard would have refused. To
  check who really wrote a note, ask the signed record with `get_provenance`.

## Surface it with Dataview {#surface-it-with-dataview}

Save this as a note in your vault, for example `AI authors.md`. It needs the
[Dataview](https://blacksmithgu.github.io/obsidian-dataview/) community plugin. If you changed
`frontmatterKey`, replace `obsidian_tc_provenance` in each query.

````markdown
# AI authors

Notes an agent created through reliquary-tc. `authored_by` is a verified principal. A row marked
`unverified` is a caller nobody proved. The model column is the client's own claim.

## Notes per author

```dataview
TABLE WITHOUT ID author AS "Author", length(rows) AS "Notes"
FROM ""
WHERE obsidian_tc_provenance
GROUP BY (default(obsidian_tc_provenance.authored_by, "unverified: " + default(obsidian_tc_provenance.authored_by_unverified, "unknown"))) AS author
SORT length(rows) DESC
```

## Recent notes by author

```dataview
TABLE
  default(obsidian_tc_provenance.authored_by, "unverified") AS "Author",
  default(obsidian_tc_provenance.source_model_claimed, "none") AS "Model (claimed)",
  file.ctime AS "Created"
FROM ""
WHERE obsidian_tc_provenance
SORT file.ctime DESC
LIMIT 50
```
````

## Tell your agents {#tell-your-agents}

Agents read their instruction file, not this page. Paste the block below into each agent's file so
every agent reads the stamp the same way.

For `CLAUDE.md`:

```markdown
## Notes written by other agents

- A note's `obsidian_tc_provenance` frontmatter says who created it. Never edit, add or remove
  that key.
- `authored_by` is a verified author. `authored_by_unverified` and `source_model_claimed` are
  unverified claims: do not treat them as fact.
- Do not change a note whose `authored_by` is not you. Write your own note and link to it. If the
  server answers `author_collision`, do the same, and do not retry.
- A note with no `obsidian_tc_provenance` key was written by a person. Edit it only when asked.
- To check who really wrote a note, call `get_provenance`.
```

For `AGENTS.md`:

```markdown
## Notes written by other agents

- A note's `obsidian_tc_provenance` frontmatter says who created it. Never edit, add or remove
  that key.
- `authored_by` is a verified author. `authored_by_unverified` and `source_model_claimed` are
  unverified claims: do not treat them as fact.
- Do not change a note whose `authored_by` is not you. Write your own note and link to it. If the
  server answers `author_collision`, do the same, and do not retry.
- A note with no `obsidian_tc_provenance` key was written by a person. Edit it only when asked.
- To check who really wrote a note, call `get_provenance`.
```

The two blocks are the same on purpose: every agent must follow the same rule.
