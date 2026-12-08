---
type: Fixed
---
- **The vault lifecycle test no longer fails when the watcher reports one external write twice.**
  It counted note preparations after the write and expected exactly one more. The server prepares
  once per watcher flush, so a second filesystem event for the same write adds a preparation that
  finds the note unchanged and writes nothing. The test now requires exactly one preparation that
  did real work and allows any number that did none. Test only; nothing to do.
