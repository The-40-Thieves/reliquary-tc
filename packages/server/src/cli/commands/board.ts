// `reliquary-tc board holds [path] [--all] [--json]` lists the held coordination board writes that
// wait for a human decision, or for the retry that uses one. `reliquary-tc board approve|deny <ref>
// [--config <path>]` decides one: the sender's next identical retry commits (approve) or is refused
// (deny), once, within 24 hours.
// `reliquary-tc board decisions [path] [--json]` lists every decision made, by whom and when used.
//
// Same boundary as `auth`: filesystem access to the cache directory is the credential, so the
// operator's shell decides and no agent token can. A missing auth.db is never created here: it
// holds no hold, so `holds` lists none and a decision names an unknown reference. `holds` opens
// read-only and lists none on an auth.db from before the board_holds table. `decisions` brings an
// older auth.db up to date first, which copies the decisions it already has into the record.
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { version as VERSION } from "../../../package.json";
import {
  BOARD_DECISION_TTL_MS,
  BOARD_HOLD_TTL_MS,
  type BoardHold,
  type BoardHoldCount,
  boardDecisionEvent,
  countBoardHolds,
  type DecidedBoardHold,
  decideBoardHold,
  listBoardDecisions,
  listBoardHolds,
  liveDecision,
} from "../../auth/board-approvals";
import { authDbPath } from "../../auth/registry";
import { openConfiguredDatabase } from "../../db/open";
import { provisionAuthDb } from "../../db/provision";
import { CliError } from "../cli-error";
import { type Cmd, resolveOrUsageExit } from "../shared";
import { auditAuthEvent } from "./auth-audit";

const iso = (t: number | null) => (t === null ? "-" : new Date(t).toISOString());

/** The system account that runs the command: the operator, as far as the command can know. The user
 *  id is what tells accounts apart: one with no passwd entry has no name, and Bun reads the name from
 *  the environment. Windows has no user id. */
function systemAccount(): string {
  let name = "unknown";
  try {
    name = userInfo().username;
  } catch {
    // no passwd entry
  }
  const uid = process.geteuid?.();
  return uid === undefined ? name : `${name} (uid ${uid})`;
}

function stateOf(h: BoardHold, now: number): string {
  const decided = `${h.decision === "allow" ? "approved" : "denied"} ${iso(h.decidedAt)}`;
  if (h.consumedAt !== null) return `${decided}, used ${iso(h.consumedAt)}`;
  if (liveDecision(h, now))
    return `${decided}, waits for a retry until ${iso((h.decidedAt ?? 0) + BOARD_DECISION_TTL_MS)}`;
  const expired = (h.decidedAt ?? h.heldAt) + BOARD_HOLD_TTL_MS <= now;
  if (h.decision === null) return expired ? "expired" : "pending";
  return `${expired ? "" : "pending again: "}${decided}, expired unused`;
}

function printHolds(holds: BoardHold[], counts: BoardHoldCount[], now: number): void {
  for (const h of holds) {
    process.stdout.write(
      `${h.ref}\n  board ${h.board}  ${h.kind} from ${h.sender} (${h.messageId})  held ${iso(h.heldAt)}  ${stateOf(h, now)}\n`,
    );
  }
  for (const { board, sender, held, decided } of counts) {
    const some = decided > 0 ? `, ${decided} of them decided` : "";
    process.stdout.write(`waiting: ${held} from ${sender} on board ${board}${some}\n`);
  }
}

export async function run_board(cmd: Cmd<"board">): Promise<void> {
  const cfg = resolveOrUsageExit(cmd.configPath);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- auth.db under the operator's configured cache directory, the same path every auth command opens.
  const present = existsSync(authDbPath(cfg.cacheDir));
  if (cmd.sub === "holds") {
    if (!present) {
      process.stdout.write(cmd.json ? "[]\n" : "no held board writes\n");
      return;
    }
    const db = await openConfiguredDatabase(cfg, "auth.db", { readonly: true });
    try {
      const now = Date.now();
      const holds = listBoardHolds(db, { all: cmd.all, now });
      if (cmd.json) {
        process.stdout.write(`${JSON.stringify(holds, null, 2)}\n`);
      } else if (holds.length === 0) {
        process.stdout.write("no held board writes\n");
      } else {
        printHolds(holds, countBoardHolds(db, now), now);
      }
    } finally {
      db.close?.();
    }
    return;
  }
  if (cmd.sub === "decisions") {
    if (!present) {
      process.stdout.write(cmd.json ? "[]\n" : "no decisions on held board writes\n");
      return;
    }
    const db = await openConfiguredDatabase(cfg, "auth.db", { ownerOnly: true });
    try {
      provisionAuthDb(db, { version: VERSION });
      const decisions = listBoardDecisions(db);
      if (cmd.json) {
        process.stdout.write(`${JSON.stringify(decisions, null, 2)}\n`);
      } else if (decisions.length === 0) {
        process.stdout.write("no decisions on held board writes\n");
      } else {
        for (const d of decisions) {
          process.stdout.write(
            `${d.ref}\n  board ${d.board}  ${d.kind} from ${d.sender}  ${d.decision === "allow" ? "approved" : "denied"} ${iso(d.decidedAt)} by ${d.by} (${d.how}), ${d.usedAt === null ? "not used" : `used ${iso(d.usedAt)}`}\n`,
          );
        }
      }
    } finally {
      db.close?.();
    }
    return;
  }
  if (!present) throw new CliError(`no held board write has reference ${cmd.ref}`);
  const decision = cmd.sub === "approve" ? "allow" : "deny";
  const db = await openConfiguredDatabase(cfg, "auth.db", { ownerOnly: true });
  let decided: DecidedBoardHold;
  try {
    provisionAuthDb(db, { version: VERSION });
    decided = decideBoardHold(db, cmd.ref, decision, { by: systemAccount(), how: "cli" });
  } catch (e) {
    throw new CliError(e instanceof Error ? e.message : String(e));
  } finally {
    db.close?.();
  }
  process.stdout.write(
    `${cmd.sub === "approve" ? "approved" : "denied"} ${cmd.ref}: the sender's next identical retry within 24 hours is ${cmd.sub === "approve" ? "committed" : "refused"}\n`,
  );
  await auditAuthEvent(cfg, boardDecisionEvent(decided));
}
