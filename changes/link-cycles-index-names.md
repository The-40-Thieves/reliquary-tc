---
type: Added
tool-description-change: find_link_cycles
---
- **`find_link_cycles` can leave out index-note links with `index_names`.** Pass up to 32 note names or globs (for example `index`, `README`, `_*`, or `{folder}` for a note named like the folder that holds it; matched without case against the file name less `.md`). Links between a matching note and the notes in its folder or below are dropped in both directions before loops are built, and the result reports how many as `ignored_index_links`. A loop that passes through an index note by links to other folders is still listed. Without `index_names` the result is unchanged. The tool's description changed, so clients that key approval to it ask again. Refs #1332.
