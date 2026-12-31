// The approval gate for coordination board writes, and the held writes it keeps in auth.db.
//
// The board host asks `approve(stored)` before it commits an envelope. For a kind the board holds,
// the gate records the envelope as held and answers `hold` with the envelope hash as the reference;
// the board refuses the write with `approval_pending` and that reference, and the sender retries
// the identical envelope later. A human decides with `reliquary-tc board approve|deny <ref>`. The
// next identical retry consumes the decision: it commits when approved and is refused when denied.
// A decision answers one retry and expires after 24 hours; after either, the envelope is held again.
//
// What is held is bounded: a sender has at most MAX_OPEN_HOLDS writes waiting on a board, for a
// decision or for the retry that uses it, of at most MAX_HELD_BYTES each, and an undecided hold is
// dropped after 30 days. A write past a limit is refused, not held, and the server log says why: the
// board answers the sender `approval_denied`, as for a write a human denied. Every decision is also
// recorded in board_decisions, which outlives the hold.
//
// The agent cannot decide: nothing here reachable by a board write writes a decision. The reference
// is H(stored envelope) (caravanserai spec section 3), so an approval covers exactly the bytes the
// human was shown, and a changed envelope is a new hold.
import { createHash } from "node:crypto";
import type { AuditEvent } from "../audit";
import { inWriteTransaction } from "../db/txn";
import type { Database } from "../db/types";
import { encodeGitDiagnostic } from "../git-sync/diagnostics";
import { canonicalJson } from "../hash";

/** The approval gate's answer, in the shape the board host's policy returns. `reason` is set when a
 *  limit refused the write. It is for the caller of the gate: the board core reads only `approval`
 *  and `ref`, so the sender does not see it. */
export type BoardApproval =
  | { approval: "allow" }
  | { approval: "deny"; reason?: string }
  | { approval: "hold"; ref: string };

export type BoardDecision = "allow" | "deny";
/** Where a decision was made: the `board` command, or the review page. */
type DecisionRoute = "cli" | "browser";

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
   *  column existed and not retried since, or larger than MAX_HELD_BYTES. */
  envelope: string | null;
}

/** A hold with the decision just made on it. */
export type DecidedBoardHold = BoardHold & {
  decision: BoardDecision;
  decidedAt: number;
  decidedBy: string;
};

/** One row of the record of decisions. */
export interface BoardDecisionRecord {
  ref: string;
  board: string;
  sender: string;
  kind: string;
  decision: BoardDecision;
  by: string;
  how: DecisionRoute;
  decidedAt: number;
  /** When a retry used the decision; null while none has. */
  usedAt: number | null;
}

/** How long a decision waits for the retry it answers. */
export const BOARD_DECISION_TTL_MS = 24 * 60 * 60 * 1000;
/** How long an undecided hold waits, and a decided one is kept. */
export const BOARD_HOLD_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Holds one sender may have on one board, until a retry uses their decision. */
export const MAX_OPEN_HOLDS = 50;
/** The largest envelope that is held, in bytes of its RFC 8785 form. */
export const MAX_HELD_BYTES = 64 * 1024;
/** How long a log line about a refused write is not repeated. */
const LOG_REPEAT_MS = 60 * 60 * 1000;
/** Different log lines about refused writes in that time. */
const MAX_LOG_LINES = 100;
const REF = /^sha256:[0-9a-f]{64}$/;

const COLUMNS = `ref, board, sender, message_id AS messageId, kind, held_at AS heldAt,
  decision, decided_at AS decidedAt, decided_by AS decidedBy, consumed_at AS consumedAt, envelope`;

/** A waiting hold counts toward its sender's limit: it waits for a decision, or for the retry that
 *  uses one, and is not yet dropped. */
const WAITING = "consumed_at IS NULL AND COALESCE(decided_at, held_at) > ?";
/** An open hold is a waiting one that can be decided: undecided, or its decision expired unused. */
const OPEN = `${WAITING} AND (decision IS NULL OR decided_at <= ?)`;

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
export function liveDecision(hold: BoardHold, t: number): boolean {
  return (
    hold.decision !== null &&
    hold.consumedAt === null &&
    (hold.decidedAt ?? 0) + BOARD_DECISION_TTL_MS > t
  );
}

function dropExpiredHolds(db: Database, t: number): void {
  db.prepare("DELETE FROM board_holds WHERE COALESCE(decided_at, held_at) <= ?").run(
    t - BOARD_HOLD_TTL_MS,
  );
}

/** The hold `ref` names. Deletes every expired hold first, so it never returns one. */
function currentHold(db: Database, ref: string, t: number): BoardHold | undefined {
  dropExpiredHolds(db, t);
  return db.prepare(`SELECT ${COLUMNS} FROM board_holds WHERE ref = ?`).get(ref) as
    | BoardHold
    | undefined;
}

const fitsHold = (bytes: string) => Buffer.byteLength(bytes, "utf8") <= MAX_HELD_BYTES;

/** Why a write cannot be held now, or undefined when it can. */
function holdRefusal(
  db: Database,
  write: { board: string; sender: string; bytes: string },
): string | undefined {
  if (!fitsHold(write.bytes)) {
    return `a write that waits for a decision may have at most ${MAX_HELD_BYTES} bytes`;
  }
  // A decided hold counts until its decision is used: unused, it waits for a decision again.
  const { n } = db
    .prepare(
      "SELECT COUNT(*) AS n FROM board_holds WHERE board = ? AND sender = ? AND consumed_at IS NULL",
    )
    .get(write.board, write.sender) as { n: number };
  return n < MAX_OPEN_HOLDS
    ? undefined
    : `the sender has reached the limit of ${MAX_OPEN_HOLDS} writes on this board that wait for a decision or for the retry that uses it`;
}

/** A value from an envelope as a log line shows it: quoted, on one line, at most 200 characters. */
const logged = (value: string) => encodeGitDiagnostic(JSON.stringify(value.slice(0, 200)));

/** Passes a line on unless it was passed on in the last hour: a sender can retry a refused write
 *  at any rate. The number of different lines in an hour is bounded too. */
function withoutRepeats(warn: (line: string) => void): (line: string, t: number) => void {
  const written = new Map<string, number>();
  return (line, t) => {
    for (const [old, at] of written) if (at <= t - LOG_REPEAT_MS) written.delete(old);
    if (written.has(line) || written.size >= MAX_LOG_LINES) return;
    written.set(line, t);
    warn(line);
  };
}

/**
 * The approval gate over `db` (auth.db). `holdKinds(board)` names the kinds that board holds for a
 * human; every other kind is allowed. `warn` takes a line when a limit refuses a write, the same
 * line at most once an hour, and defaults to stderr. Synchronous, as the board host requires.
 */
export function boardApprovalGate(
  db: Database,
  opts: {
    holdKinds: (board: string) => readonly string[];
    now?: () => number;
    warn?: (line: string) => void;
  },
): (stored: unknown) => BoardApproval {
  const now = opts.now ?? Date.now;
  const warn = withoutRepeats(
    opts.warn ?? ((line) => void process.stderr.write(`[boards] ${line}\n`)),
  );
  return (stored) => {
    const kind = text(stored, "kind");
    const board = text(stored, "board");
    // Fail closed: the core only stores shaped envelopes, so this is never a real write.
    if (kind === undefined || board === undefined) return { approval: "deny" };
    if (!opts.holdKinds(board).includes(kind)) return { approval: "allow" };
    const bytes = canonicalJson(stored);
    const ref = refOf(bytes);
    const sender = text(stored, "sender") ?? "";
    const answer = inWriteTransaction(db, "board_approval", (): BoardApproval => {
      // Read the clock once the write lock is held: a wait for it must not stretch a decision's
      // 24 hours.
      const t = now();
      const hold = currentHold(db, ref, t);
      if (hold?.decision != null && liveDecision(hold, t)) {
        db.prepare("UPDATE board_holds SET consumed_at = ? WHERE ref = ?").run(t, ref);
        db.prepare(
          "UPDATE board_decisions SET used_at = ? WHERE ref = ? AND decided_at = ? AND used_at IS NULL",
        ).run(t, ref, hold.decidedAt);
        return { approval: hold.decision };
      }
      if (hold?.consumedAt === null) {
        // Already open: undecided, or its decision expired unused. It keeps its place in the list.
        if (hold.envelope === null && fitsHold(bytes)) {
          // Held before the envelope column existed: the same ref, so the same bytes.
          db.prepare("UPDATE board_holds SET envelope = ? WHERE ref = ?").run(bytes, ref);
        }
        return { approval: "hold", ref };
      }
      // A new hold, or one whose decision was used and that waits for a new one.
      const reason = holdRefusal(db, { board, sender, bytes });
      if (reason !== undefined) return { approval: "deny", reason };
      db.prepare("DELETE FROM board_holds WHERE ref = ?").run(ref);
      db.prepare(
        `INSERT INTO board_holds (ref, board, sender, message_id, kind, held_at, envelope)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run(ref, board, sender, text(stored, "message_id") ?? "", kind, t, bytes);
      return { approval: "hold", ref };
    });
    if (answer.approval === "deny" && answer.reason !== undefined) {
      warn(
        `refused a ${logged(kind)} write from ${logged(sender)} on board ${logged(board)}: ${answer.reason}. The same refusal is logged at most once an hour`,
        now(),
      );
    }
    return answer;
  };
}

/**
 * Decide a held write, and record the decision. Refuses a reference that names no hold, or a hold
 * whose decision still answers the next retry. A decision that was used or expired can be replaced.
 * Deciding a used hold again makes it wait again, also when its sender is at MAX_OPEN_HOLDS.
 */
export function decideBoardHold(
  db: Database,
  ref: string,
  decision: BoardDecision,
  opts: { by: string; how: DecisionRoute; now?: () => number },
): DecidedBoardHold {
  if (!REF.test(ref)) throw new Error(`${JSON.stringify(ref)} is not an envelope hash`);
  const now = opts.now ?? Date.now;
  // In a transaction of its own, so that a decision that is refused or fails does not undo it.
  inWriteTransaction(db, "board_approval", () => dropExpiredHolds(db, now()));
  return inWriteTransaction(db, "board_approval", () => {
    // As in the gate: the clock is read once the write lock is held.
    const t = now();
    const hold = currentHold(db, ref, t);
    if (hold === undefined) throw new Error(`no held board write has reference ${ref}`);
    if (liveDecision(hold, t)) {
      throw new Error(`held board write ${ref} is already decided (${hold.decision})`);
    }
    db.prepare(
      `UPDATE board_holds SET decision = ?, decided_at = ?, decided_by = ?, consumed_at = NULL
       WHERE ref = ?`,
    ).run(decision, t, opts.by, ref);
    db.prepare(
      `INSERT INTO board_decisions (ref, board, sender, kind, decision, decided_by, how, decided_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(ref, hold.board, hold.sender, hold.kind, decision, opts.by, opts.how, t);
    return { ...hold, decision, decidedAt: t, decidedBy: opts.by, consumedAt: null };
  });
}

/** The audit event of a decision: the reference in `args_hash`, the board in `error_code` (the
 *  column that carries an event's detail). */
export function boardDecisionEvent(hold: DecidedBoardHold): AuditEvent {
  return {
    ts: hold.decidedAt,
    caller: hold.decidedBy,
    status: "ok",
    error_code: hold.board,
    args_hash: hold.ref,
    event_type: hold.decision === "allow" ? "board_hold_approved" : "board_hold_denied",
  };
}

/** False on an auth.db from before the board_holds table, which holds nothing. */
function hasHolds(db: Database): boolean {
  return (
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'board_holds'")
      .get() !== undefined
  );
}

/**
 * Waiting holds, oldest first: the first `limit` of those after the hold `after`. `liveDecision`
 * tells those that wait for a retry from those that wait for a decision. With `all`, every recorded
 * hold.
 */
export function listBoardHolds(
  db: Database,
  opts: {
    all?: boolean;
    now?: number;
    after?: Pick<BoardHold, "heldAt" | "ref">;
    limit?: number;
  } = {},
): BoardHold[] {
  if (!hasHolds(db)) return [];
  const { after } = opts;
  return db
    .prepare(
      `SELECT ${COLUMNS} FROM board_holds WHERE ${opts.all ? "TRUE" : WAITING}
       AND (held_at, ref) > (?, ?) ORDER BY held_at, ref LIMIT ?`,
    )
    .all(
      ...(opts.all ? [] : [(opts.now ?? Date.now()) - BOARD_HOLD_TTL_MS]),
      after?.heldAt ?? -1,
      after?.ref ?? "",
      opts.limit ?? -1,
    ) as BoardHold[];
}

/** The open hold `ref` names, if there is one. */
export function openBoardHold(db: Database, ref: string, now: number): BoardHold | undefined {
  return db
    .prepare(`SELECT ${COLUMNS} FROM board_holds WHERE ref = ? AND ${OPEN}`)
    .get(ref, now - BOARD_HOLD_TTL_MS, now - BOARD_DECISION_TTL_MS) as BoardHold | undefined;
}

/** How many waiting holds a sender has on a board. */
export interface BoardHoldCount {
  board: string;
  sender: string;
  /** All of them: what MAX_OPEN_HOLDS limits. */
  held: number;
  /** Those of them that are decided and wait for the sender's retry. */
  decided: number;
}

/** Waiting holds per board and sender, the one waiting longest first. */
export function countBoardHolds(db: Database, now: number): BoardHoldCount[] {
  if (!hasHolds(db)) return [];
  return db
    .prepare(
      `SELECT board, sender, COUNT(*) AS held,
         COUNT(CASE WHEN decided_at > ? THEN 1 END) AS decided
       FROM board_holds WHERE ${WAITING}
       GROUP BY board, sender ORDER BY MIN(held_at), board, sender`,
    )
    .all(now - BOARD_DECISION_TTL_MS, now - BOARD_HOLD_TTL_MS) as BoardHoldCount[];
}

/** Every recorded decision, oldest first. */
export function listBoardDecisions(db: Database): BoardDecisionRecord[] {
  return db
    .prepare(
      `SELECT ref, board, sender, kind, decision, decided_by AS "by", how,
         decided_at AS decidedAt, used_at AS usedAt FROM board_decisions ORDER BY id`,
    )
    .all() as BoardDecisionRecord[];
}
