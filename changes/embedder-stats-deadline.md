---
type: Fixed
---
- **A flaky embedder host test no longer fails on slow runners.** The test that checks a hung stats request does not end the embedder child used one 300 ms deadline for child startup, embeds and stats alike, so a slow runner could miss it twice and reject the embed. The child-process host now accepts a separate stats deadline (internal option, defaults to the request deadline), and the test shortens only that one. No behavior change and nothing to do for users.
