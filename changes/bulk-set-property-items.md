---
type: Added
tool-description-change: bulk_set_property
---
- **`bulk_set_property` takes a value per note.** Pass `items: [{path, value}]` in place of `paths` and `value` to set a different value on each note in one call, so a backfill whose value depends on the note needs one confirmation, not one per distinct value. `paths` with a shared `value` works as before. A call that gives both forms, neither, or the same path twice in `items` is refused before anything is written. The tool's description changed, so clients that key approval to it ask once more.
- **The approval prompt for a bulk tool says how much it covers.** A confirmation of `bulk_set_property`, `bulk_create_notes` or `bulk_move_notes` now shows the number of notes, and for `bulk_set_property` the number of distinct values, in the native prompt and in the text instruction. The `elicit_required` error carries the same counts as `details.scope`.
