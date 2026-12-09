---
type: Added
---
- **`doctor` reports online-only cloud notes.** A new check, `index.cloud-placeholders`, says whether this host can detect online-only cloud files (iCloud, OneDrive Files On-Demand). When it cannot, on macOS or Windows without the compiled native module, the check warns that indexing reads those notes, which downloads them. `doctor --probe` also counts the online-only notes of each vault, with the metadata call the index pass uses and without opening a file. A count above zero means those notes are not indexed or searchable until they are downloaded, or until `indexing.cloudPlaceholders` is set to `download`.
