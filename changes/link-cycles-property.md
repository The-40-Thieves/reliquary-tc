---
type: Added
tool-description-change: find_link_cycles
---
- **`find_link_cycles` has a property mode.** `property` names one frontmatter property, for example `superseded_by`; only links written in that property count (the name is matched without case), so the result is the loops in that one relation, such as A superseded by B and B superseded by A. `min_length` defaults to 2 in this mode, because a pair there is a data error, and stays 3 otherwise; an explicit `min_length` always applies. It combines with `folder` and `index_names`. A note whose property links to itself is not reported. The tool's description changed, so clients that key approval to it ask again. Refs #1332.
