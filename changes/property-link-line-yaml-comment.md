---
type: Fixed
---
- **A property link's line and column no longer point at a YAML comment.** When a frontmatter comment held the same `[[link]]` as a later property value, the position reported for the property link (in `get_outgoing_links`, `get_backlinks` and the new `find_link_cycles` `link_context`) was the comment's. The comment is now skipped, so the position is the value's.
