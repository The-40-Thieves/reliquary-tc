---
type: Security
---
- **Restrict attachment listing and deletion to supported attachment formats.** Extension filters may narrow the supported formats but cannot add unrelated file types. Deletion checks attachment type before confirmation and again before making changes; reads also check the resolved file's type. Existing folder ACLs and confirmation requirements still apply.
