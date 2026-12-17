---
type: Added
---
- **A human approval gate for coordination board writes.** `boardApprovalGate(authDb, { holdKinds })` is the approval policy a board host calls before committing an envelope: a kind the board holds is recorded in auth.db's new `board_holds` table and refused with `approval_pending` and its envelope hash as the reference, and every other kind is allowed. The operator decides with `reliquary-tc board approve|deny <ref>` and lists pending holds with `reliquary-tc board holds`. The sender's next identical retry commits (approved) or is refused (denied); a decision answers that one retry and expires after 24 hours, and a changed envelope is held again. Agents have no way to decide. Nothing uses the gate yet; it is the approval policy a mounted board host will take.
