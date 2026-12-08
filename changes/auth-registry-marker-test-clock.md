---
type: Fixed
---
- **The auth registry marker test no longer fails on a slow runner.** It relied on a second
  connection's cached "not initialised" reading, which lasts one second of wall clock, still being
  valid when that connection wrote. A runner that took longer saw the write refused and the marker
  removed, which is the correct behaviour for that case. The test now holds the clock still across
  that span. Test only; nothing to do.
