---
type: Added
---

- **Held board writes can now be approved or declined from the managed-review pages.** An operator whose account allows the `admin:board` scope sees held writes at `/oauth/review/board`, reads the stored request, and decides it with a passkey. The decision lands in the same holds table the `reliquary-tc board approve|deny` commands use, so whichever decides first wins. Holds now keep the full request they were raised for; older holds without it show no decision buttons.
