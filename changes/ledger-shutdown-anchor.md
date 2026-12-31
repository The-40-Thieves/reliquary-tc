---
type: Fixed
---
- **The server writes a last ledger anchor when it shuts down.** With a `ledger` section, a chain head that moved since the last interval was anchored only after the next start, although the setting's description promised an anchor on shutdown. Now `close()` writes that anchor once stdio and the HTTP listeners have closed and before the signing keys do. It waits at most 5 seconds for the companion plugin's git bridge, then logs one `[ledger]` line, gives that anchor up and goes on; the next server writes it, unless the bridge had already staged the ledger file, which then waits to be committed or unstaged by hand. The forced exit after a stop signal moves from 15 to 20 seconds to leave room for that wait.
