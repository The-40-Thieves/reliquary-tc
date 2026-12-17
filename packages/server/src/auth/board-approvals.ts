// The approval gate for coordination board writes, and the held writes it keeps in auth.db.
//
// The board host asks `approve(stored)` before it commits an envelope. For a kind the board holds,
// the gate records the envelope as held and answers `hold` with the envelope hash as the reference;
// the board refuses the write with `approval_pending` and that reference, and the sender retries
// the identical envelope later. A human decides with `reliquary-tc board approve|deny <ref>`. The
// next identical retry consumes the decision: it commits when approved and is refused when denied.
// A decision answers one retry and expires after 24 hours; after either, the envelope is held again.
//
// The agent cannot decide: nothing here reachable by a board write writes a decision. The reference
// is H(stored envelope) (caravanserai spec section 3), so an approval covers exactly the bytes the
// human was shown, and a changed envelope is a new hold.
import { createHash } from "node:crypto";
import { inWriteTransaction } from "../db/txn";
import type { Database } from "../db/types";
import { canonicalJson } from "../hash";

/** The approval gate's answer, in the shape the board host's policy returns. */
export type BoardApproval = { approval: "allow" | "deny" } | { approval: "hold"; ref: string };

export type BoardDecision = "allow" | "deny";

export interface BoardHold {
  ref: string;
  board: string;
  sender: string;
  messageId: string;
  kind: string;
  heldAt: number;
  decision: BoardDecision | null;
  decidedAt: number | null;
  decidedBy: string | null;
  consumedAt: number | null;
  /** The held envelope's RFC 8785 bytes, which hash to `ref`. Null only on a row held before the
   *  column existed and not retried since. */
  envelope: string | null;
}

/** How long a decision waits for the retry it answers. */
export const BOARD_DECISION_TTL_MS = 24 * 60 * 60 * 1000;
/** Holds and decisions older than this are dropped when a new hold is recorded. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const REF = /^sha256:[0-9a-f]{64}$/;

const COLUMNS = `ref, board, sender, message_id AS messageId, kind, held_at AS heldAt,
  decision, decided_at AS decidedAt, decided_by AS decidedBy, consumed_at AS consumedAt, envelope`;

const refOf = (bytes: string) =>
  `sha256:${createHash("sha256").update(bytes, "utf8").digest("hex")}`;

/** H(stored envelope): `sha256:` and the hex SHA-256 of its RFC 8785 bytes. `canonicalJson`
 *  matches RFC 8785 for any value parsed from JSON, which is all a stored envelope can be. */
export function boardEnvelopeRef(stored: unknown): string {
  return refOf(canonicalJson(stored));
}

function text(stored: unknown, key: string): string | undefined {
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) return undefined;
  // eslint-disable-next-line security/detect-object-injection -- key is always a fixed envelope field name ("kind", "board", "sender", "message_id") passed by this module.
  const v = (stored as Record<string, unknown>)[key];
  return typeof v === "string" ? v : undefined;
}

/** A decision that still answers the next retry: made, not yet used, and under 24 hours old. */
function liveDecision(hold: BoardHold, t: number): boolean {
  return (
    hold.decision !== null &&
    hold.consumedAt === null &&
    (hold.decidedAt ?? 0) + BOARD_DECISION_TTL_MS > t
  );
}

function readHold(db: Database, ref: string): BoardHold | undefined {
  return db.prepare(`SELECT ${COLUMNS} FROM board_holds WHERE ref = ?`).get(ref) as
    | BoardHold
    | undefined;
}

/**
 * The approval gate over `db` (auth.db). `holdKinds(board)` names the kinds that board holds for a
 * human; every other kind is allowed. Synchronous, as the board host requires.
 */
export function boardApprovalGate(
  db: Database,
  opts: { holdKinds: (board: string) => readonly string[]; now?: () => number },
): (stored: unknown) => BoardApproval {
  const now = opts.now ?? Date.now;
  return (stored) => {
    const kind = text(stored, "kind");
    const board = text(stored, "board");
    // Fail closed: the core only stores shaped envelopes, so this is never a real write.
    if (kind === undefined || board === undefined) return { approval: "deny" };
    if (!opts.holdKinds(board).includes(kind)) return { approval: "allow" };
    const bytes = canonicalJson(stored);
    const ref = refOf(bytes);
    return inWriteTransaction(db, "board_approval", (): BoardApproval => {
      // Read the clock once the write lock is held: a wait for it must not stretch a decision's
      // 24 hours.
      const t = now();
      const hold = readHold(db, ref);
      if (hold?.decision != null && liveDecision(hold, t)) {
        db.prepare("UPDATE board_holds SET consumed_at = ? WHERE ref = ?").run(t, ref);
        return { approval: hold.decision };
      }
      if (hold === undefined) {
        // Only old decisions go: a pending hold stays until a human decides it.
        db.prepare("DELETE FROM board_holds WHERE decision IS NOT NULL AND decided_at < ?").run(
          t - RETENTION_MS,
        );
        db.prepare(
          `INSERT INTO board_holds (ref, board, sender, message_id, kind, held_at, envelope)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          ref,
          board,
          text(stored, "sender") ?? "",
          text(stored, "message_id") ?? "",
          kind,
          t,
          bytes,
        );
      } else if (hold.decision !== null) {
        // Consumed or expired: the envelope waits for a new decision.
        db.prepare(
          `UPDATE board_holds SET held_at = ?, decision = NULL, decided_at = NULL,
             decided_by = NULL, consumed_at = NULL, envelope = ? WHERE ref = ?`,
        ).run(t, bytes, ref);
      } else if (hold.envelope === null) {
        // Held before the envelope column existed: the same ref, so the same bytes.
        db.prepare("UPDATE board_holds SET envelope = ? WHERE ref = ?").run(bytes, ref);
      }
      return { approval: "hold", ref };
    });
  };
}

/**
 * Decide a held write. Refuses a reference that names no hold, or a hold whose decision still
 * answers the next retry. A decision that was used or expired can be replaced.
 */
export function decideBoardHold(
  db: Database,
  ref: string,
  decision: BoardDecision,
  opts: { by: string; now?: () => number },
): BoardHold {
  if (!REF.test(ref)) throw new Error(`${JSON.stringify(ref)} is not an envelope hash`);
  const now = opts.now ?? Date.now;
  return inWriteTransaction(db, "board_approval", () => {
    // As in the gate: the clock is read once the write lock is held.
    const t = now();
    const hold = readHold(db, ref);
    if (hold === undefined) throw new Error(`no held board write has reference ${ref}`);
    if (liveDecision(hold, t)) {
      throw new Error(`held board write ${ref} is already decided (${hold.decision})`);
    }
    db.prepare(
      `UPDATE board_holds SET decision = ?, decided_at = ?, decided_by = ?, consumed_at = NULL
       WHERE ref = ?`,
    ).run(decision, t, opts.by, ref);
    return { ...hold, decision, decidedAt: t, decidedBy: opts.by, consumedAt: null };
  });
}

/**
 * Held writes awaiting a decision, oldest first: undecided, or decided but expired unused. With
 * `all`, every recorded hold. An auth.db from before the board_holds table holds none.
 */
export function listBoardHolds(
  db: Database,
  opts: { all?: boolean; now?: number } = {},
): BoardHold[] {
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_holds'")
    .get();
  if (table === undefined) return [];
  const where = opts.all
    ? ""
    : "WHERE decision IS NULL OR (consumed_at IS NULL AND decided_at + ? <= ?)";
  const args = opts.all ? [] : [BOARD_DECISION_TTL_MS, opts.now ?? Date.now()];
  return db
    .prepare(`SELECT ${COLUMNS} FROM board_holds ${where} ORDER BY held_at, ref`)
    .all(...args) as BoardHold[];
}
