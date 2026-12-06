---
type: Changed
---
- **`lint_wiki` and `vault_health_score` now count the link loops `find_link_cycles` lists.** Both used a single depth-first pass that could miss loops and depended on file order; they now run the same complete enumeration with the same default bounds (3 to 10 notes). `lint_wiki`'s `cycles` check can propose loops it missed before, in a stable order. `vault_health_score`'s `metrics.cycles` changes for the same vault: two-note pairs (a note and the note that links back) and loops longer than 10 notes no longer count, and loops the single pass missed now do, so the score rises on a vault whose loops were mostly pairs and can fall on a densely linked one. The count still stops at 100 and the penalty at 10 loops. Refs #1332.
