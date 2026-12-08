---
type: Changed
---
- **The tool wiring order comment now says what the compiler enforces.** The header of `runtime/tool-wiring.ts` called the whole composition order load-bearing. Only M2-M8 after the plugin bridges matters, and a required `m4Deps` already makes the wrong order a compile error; M1 has no bridge dependency. Comment only: no behaviour change and nothing for a user to do.
