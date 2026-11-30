---
type: Added
config-schema-change: embeddings.chunkContext
---
- **Opt-in searchable frontmatter.** Set `embeddings.chunkContext` to `{ "enabled": true, "frontmatterFields": ["summary", "tags"] }` to prefix selected fields in vector and lexical chunk text. Boolean settings remain supported, and an empty field list preserves existing text and hashes. Folder `SCHEMA.md` conventions can replace the list with `searchable: [...]`; `get_conventions` reports it and lint warns about missing fields. Headers are bounded and retained for lexical rebuilds. Raw display text stays unchanged.
