import { mkdirSync } from "node:fs";
import { enabledAs } from "../../auth/as-metadata";
import { normalizeUsername } from "../../auth/as-operator-store";
import {
  addReviewerDesignation,
  listReviewerDesignations,
  revokeReviewerDesignation,
} from "../../auth/as-reviewer-designations";
import { openOauthDb } from "../../auth/oauth-db";
import { CliError } from "../cli-error";
import { type Cmd, resolveOrUsageExit } from "../shared";

export async function runAuthAsReviewers(cmd: Cmd<"auth">): Promise<void> {
  const cfg = resolveOrUsageExit(cmd.configPath);
  if (!enabledAs(cfg.auth)) throw new CliError("auth.as is not enabled");
  mkdirSync(cfg.cacheDir, { recursive: true, mode: 0o700 });
  const store = await openOauthDb(cfg);
  try {
    const output = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    if (cmd.sub === "as-reviewers-list") {
      output(listReviewerDesignations(store.db, cmd.all === true));
    } else if (cmd.sub === "as-reviewers-add") {
      const username = normalizeUsername(cmd.user ?? "");
      if (!username || !cmd.grantId || !cmd.readGrantId)
        throw new CliError(
          "An explicit operator, requesting grant and independent read grant are required",
        );
      const result = addReviewerDesignation(store.db, {
        username,
        grantId: cmd.grantId,
        readGrantId: cmd.readGrantId,
        vaults: cfg.vaults.map((vault) => vault.id),
        now: Date.now(),
      });
      if (!result) throw new CliError("Reviewer designation unavailable");
      output(result);
    } else if (cmd.sub === "as-reviewers-revoke") {
      const result = revokeReviewerDesignation(store.db, cmd.designationId ?? "", Date.now());
      if (!result) throw new CliError("Reviewer designation not found");
      output(result);
    }
  } finally {
    store.close();
  }
}
