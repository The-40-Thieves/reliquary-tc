// `reliquary-tc auth as reviewers check`: why a recorded designation does or does not take effect.
// Read-only and local to the operator's shell. It prints ids and condition names, never note text,
// and a passing report approves nothing.
import { existsSync } from "node:fs";
import { enabledAs } from "../../auth/as-metadata";
import {
  checkReviewerDesignation,
  type ReviewerCheck,
  type ReviewerCondition,
} from "../../auth/as-reviewer-check";
import {
  reviewerReadPolicyMatches,
  singleReviewerDesignation,
} from "../../auth/as-reviewer-designations";
import { oauthDbPath, openOauthDb } from "../../auth/oauth-db";
import type { Database } from "../../db/types";
import { buildAcls } from "../../runtime/acl-build";
import { callerMayReadNote } from "../../vault/cas";
import { canonicalizeVaultRoot } from "../../vault/registry";
import { CliError } from "../cli-error";
import { type Cmd, resolveOrUsageExit } from "../shared";

type Config = ReturnType<typeof resolveOrUsageExit>;

/** The two path conditions: the vault's own read rules, then the live rule's own answer. */
function pathConditions(
  db: Database,
  cfg: Config,
  as: NonNullable<Config["auth"]["as"]>,
  check: ReviewerCheck,
  designationId: string,
  path: string,
): ReviewerCondition[] {
  const names = [
    [
      "path_readable",
      "the vault's read rules allow read:notes on the path (a persona's own rules are not tested)",
    ],
    ["live_policy_match", "the server's own reviewer rule accepts this designation for the path"],
  ] as const;
  const vault = cfg.vaults.find((candidate) => candidate.id === check.caller?.vault);
  if (!check.caller || !check.operatorSub || !vault)
    return names.map(([name, detail]) => ({ name, detail, result: "skipped" }));
  const built = buildAcls(cfg.acl, cfg.vaults);
  const acl = built.aclByVault.get(vault.id) ?? built.acl;
  const root = canonicalizeVaultRoot(vault.path);
  const readable = callerMayReadNote({ acl, grantedScopes: ["read:notes"] }, root, path);
  // The same pair of tests the write path makes before it offers a review.
  const selected = singleReviewerDesignation(db, check.caller);
  const policy = reviewerReadPolicyMatches(db, {
    designationId,
    operatorSub: check.operatorSub,
    caller: check.caller,
    root,
    path,
    acl,
    as,
    now: Date.now(),
  });
  const live =
    selected?.id === designationId && selected.operatorSub === check.operatorSub && policy;
  return [readable, live].map((ok, index) => ({
    name: (names[index] as (typeof names)[number])[0],
    detail: (names[index] as (typeof names)[number])[1],
    result: ok ? "pass" : "fail",
  }));
}

export async function runAuthAsReviewersCheck(cmd: Cmd<"auth">): Promise<void> {
  const cfg = resolveOrUsageExit(cmd.configPath);
  const as = enabledAs(cfg.auth);
  if (!as) throw new CliError("auth.as is not enabled");
  if (!existsSync(oauthDbPath(cfg.cacheDir)))
    throw new CliError("no authorization server store yet: nothing is designated");
  const designationId = cmd.designationId ?? "";
  const store = await openOauthDb(cfg);
  try {
    const check = checkReviewerDesignation(store.db, designationId, {
      as,
      resource: cfg.auth.resource,
      vaults: cfg.vaults.map((vault) => vault.id),
      now: Date.now(),
    });
    const conditions = [
      ...check.conditions,
      ...(cmd.notePath
        ? pathConditions(store.db, cfg, as, check, designationId, cmd.notePath)
        : []),
    ];
    const unmet = conditions.filter((condition) => condition.result !== "pass");
    const report = { designationId, ok: unmet.length === 0, conditions };
    const lines = conditions.map((c) => `${c.result}\t${c.name}\t${c.detail}`);
    process.stdout.write(
      cmd.json ? `${JSON.stringify(report, null, 2)}\n` : `${lines.join("\n")}\n`,
    );
    if (unmet.length > 0)
      throw new CliError(
        `reviewer designation check: ${unmet.length} condition(s) not met (${unmet.map((c) => c.name).join(", ")})`,
      );
  } finally {
    store.close();
  }
}
