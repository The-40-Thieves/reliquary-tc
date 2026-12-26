---
type: Fixed
---
- **Editing a note that is not UTF-8 no longer damages it.** An edit reads the whole note as text and
  saves it back, so `append_note`, `add_tag` and every other partial edit replaced each byte that is not
  UTF-8 in a note saved as, for example, Windows-1252, while the call reported success. These calls now
  refuse with `invalid_input` before anything is written: the note, frontmatter, tag, link, table, Kanban,
  task, base, canvas, bookmark, workspace and periodic-note edits, `bulk_set_property` (that note only),
  `commit_wiki_page`, and the memory tools when they would rewrite such an entity note. `rewrite_link`
  lists the notes that stop it. Convert the note to UTF-8, or replace it whole with `write_note`.
