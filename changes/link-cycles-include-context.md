---
type: Added
tool-description-change: find_link_cycles
---
- **`find_link_cycles` can return the line each link of a loop is written on.** Pass `include_context: true` and the result gains `link_context`: for each returned cycle, its links as `{ from, to, line, text }`, plus `property` for a link written in frontmatter and `more` when the same link is written again. Read the lines to tell a loop of pointers ("see X", "defined in X") from one whose notes hold the fact; the server does not judge the wording. Only the notes of the returned page are read again, text is cut at 300 characters per link and 64 KiB per response (`context_truncated`), and the output is unchanged without the flag. The tool's description changed, so a client that keys approvals to it asks again. Refs #1332.
