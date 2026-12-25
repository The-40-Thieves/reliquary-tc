# Lexical search in the browser

From the repository root with the pinned Bun toolchain, run

```sh
bun build packages/server/src/browser/index.ts --target browser --outfile search.mjs
```

Load the resulting ES module inside a worker on HTTPS or localhost. Call `await buildIndex([{ path: "Notes/Launch.md", body: "# Release\\nReview the changelog" }])`. The result is a function accepting a query and an optional limit of ten by default. Each match carries a path, chunk, token count and positive BM25 score. Ties preserve input order.

The worker uses the server's Markdown splitter, heading enrichment and JavaScript tokenizer. Web Crypto computes the same SHA-256 content hashes. The in-memory index matches any query token. It does not interpret FTS expressions, open a vault, download a model or require SQLite. Pass only notes intended for the session and terminate the worker to discard the index.
