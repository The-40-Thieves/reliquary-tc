---
type: Fixed
---
- **The stalled-body test no longer fails on a slow runner.** The test for the 10 s anonymous body deadline on `/mcp` allowed the 408 only 200 ms of lateness and failed on a macOS Intel runner that took 1069 ms. It now allows 3 s, which still separates the anonymous deadline from the 30 s authenticated one. Test only; no behavior changes.
