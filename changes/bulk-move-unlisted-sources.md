---
type: Fixed
---
- **`bulk_move_notes` no longer reports `ok: true` for a file it did not move.** With `update_backlinks` on (the default), a source that is not a `.md` file, sits in a dot-folder, or was spelled in a different case than on disk (Windows and macOS) came back as moved while it stayed in place. Such a file now moves and its backlinks are rewritten, as `move_note` already did, and `dry_run` predicts the same result. A source that is not UTF-8 text, such as an image, now fails its own row with `invalid_input`, because moving it as a note would change its bytes; use `move_attachment` for it. If the move plan ever leaves out an accepted source, the call is refused before anything moves.
