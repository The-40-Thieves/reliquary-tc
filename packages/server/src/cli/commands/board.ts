// `reliquary-tc board holds [path] [--all] [--json]` lists coordination board writes held for a
// human decision. `reliquary-tc board approve|deny <ref> [--config <path>]` decides one: the
// sender's next identical retry commits (approve) or is refused (deny), once, within 24 hours.
//
// Same boundary as `auth`: filesystem access to the cache directory is the credential, so the
// operator's shell decides and no agent token can. A missing auth.db is never created here: it
// holds no hold, so `holds` lists none and a decision names an unknown reference. `holds` opens
// read-only and lists none on an auth.db from before the board_holds table.
import { existsSync } from "node:fs";
import { version as VERSION } from "../../../package.json";
import { BOARD_DECISION_TTL_MS, decideBoardHold, listBoardHolds } from "../../auth/board-approvals";
import { authDbPath } from "../../auth/registry";
import { openConfiguredDatabase } from "../../db/open";
import { provisionAuthDb } from "../../db/provision";
import { CliError } from "../cli-error";
import { type Cmd, resolveOrUsageExit } from "../shared";
import { auditAuthEvent } from "./auth-audit";

const iso = (t: number | null) => (t === null ? "-" : new Date(t).toISOString());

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
        for (const h of holds) {
          const state =
            h.decision === null
              ? "pending"
              : `${h.decision === "allow" ? "approved" : "denied"} ${iso(h.decidedAt)}${h.consumedAt !== null ? `, used ${iso(h.consumedAt)}` : (h.decidedAt ?? 0) + BOARD_DECISION_TTL_MS <= now ? ", expired unused" : ""}`;
          process.stdout.write(
            `${h.ref}\n  board ${h.board}  ${h.kind} from ${h.sender} (${h.messageId})  held ${iso(h.heldAt)}  ${state}\n`,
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
  try {
    provisionAuthDb(db, { version: VERSION });
    decideBoardHold(db, cmd.ref, decision, { by: "cli", now: Date.now() });
  } catch (e) {
    throw new CliError(e instanceof Error ? e.message : String(e));
  } finally {
    db.close?.();
  }
  process.stdout.write(
    `${cmd.sub === "approve" ? "approved" : "denied"} ${cmd.ref}: the sender's next identical retry within 24 hours is ${cmd.sub === "approve" ? "committed" : "refused"}\n`,
  );
  await auditAuthEvent(cfg, cmd.sub === "approve" ? "board_hold_approved" : "board_hold_denied");
}
