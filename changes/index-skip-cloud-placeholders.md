---
type: Added
---
- **Indexing no longer downloads online-only cloud files.** A note that is an iCloud dataless file
  or a OneDrive Files On-Demand placeholder is skipped by the boot and periodic reconcile, by
  `index_vault`, by `reliquary-tc index` and by the vault watch: it is not read, so the sync client
  does not download it. Detection is one batched metadata call in the native module (`SF_DATALESS`
  on macOS; the recall-on-data-access, recall-on-open and offline attributes on Windows) and opens
  no file. A skipped note is not a deletion: what the index already holds for it stays.
  `index_vault` reports the count in the new `notes_placeholder_skipped` output field. Set
  `indexing.cloudPlaceholders: "download"` to index every note anyway; no tool argument does this.
  Without the compiled native module on macOS or Windows these files cannot be detected and are
  read as before, and the server says so once on stderr.