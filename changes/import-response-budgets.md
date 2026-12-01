---
type: Security
---
- **Bound import provider responses and Readwise pagination.** Pensieve and Readwise requests have a 30-second request/body timeout and 8 MiB response cap. Readwise imports additionally have a five-minute budget, a 100-page, 50,000-record and 64 MiB aggregate ceiling, and reject repeated cursors. Crawl4AI uses a cancellable HTTP request with a 180-second deadline and 16 MiB uncompressed response limit. Budget violations fail the import rather than silently staging partial results. Use a more recent `--since` date for large Readwise accounts.
