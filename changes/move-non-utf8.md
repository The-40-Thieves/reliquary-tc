---
type: Fixed
---
- **Moving or copying a note no longer changes the bytes of a file that is not UTF-8.** A note saved in
  an older encoding such as Windows-1252 was read as text and written back, which replaced every byte
  that is not UTF-8 while the call reported success. `move_note` and `copy_note` now refuse such a
  source before anything is touched, as `bulk_move_notes` already did.
- **A move no longer damages a linking note that is not UTF-8.** `move_note` and `move_attachment`
  refuse the move when a note that is not UTF-8 links to the moved file, and name that note if you can
  read it. Convert it to UTF-8, or move with `update_backlinks: false` (`update_references: false` for
  an attachment). `bulk_move_notes` leaves the note alone and counts it in `unreadable_skipped`, as it
  does for a note it cannot read. A note that is not UTF-8 and does not link to the moved file does not
  stop a move; nor does a link whose own name is not UTF-8, which did not resolve before the move either.
