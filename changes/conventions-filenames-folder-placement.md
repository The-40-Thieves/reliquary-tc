---
type: Added
---
- **Folder conventions can now govern file names and what a folder holds.** In a `SCHEMA.md` `conventions:` block, `filenames.pattern` sets the pattern a note's file name must match, `filenames.unique` requires note names to be unique across the vault, `placement.allowed_types` lists the note types a folder accepts and `placement.file_types` the file extensions. The rules inherit like the frontmatter rules, are reported as `warn` or refuse the write as `block`, are checked on creates, edits, moves, copies and the bulk tools, and appear in `get_conventions` and the `lint_wiki` conventions sweep. Patterns use a regular-expression subset that the server matches in linear time; a pattern outside it is reported as a file warning.
