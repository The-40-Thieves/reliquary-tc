// `reliquary-tc auth as vaults show|set|clear`: the operator's control of one account's allowed
// vaults (`users.vaults_allowed` in oauth.db), the upper bound every consent, code exchange and
// refresh re-reads. Same authorization boundary as the other `auth as` commands: write access to
// `<cacheDir>` is the credential. It revokes and edits no grant; it prints what the new bound does
// to each live grant of the account and refuses, without `--yes`, a change that stops, resumes or moves what one issues.
import { mkdirSync } from "node:fs";
import {
  type AccountVaults,
  changeAccountVaults,
  type GrantVaultEffect,
  type Issuance,
  readAccountVaults,
  type VaultsChange,
} from "../../auth/as-account-vaults";
import { enabledAs } from "../../auth/as-metadata";
import { normalizeUsername } from "../../auth/as-operator-store";
import { openOauthDb } from "../../auth/oauth-db";
import { CliError } from "../cli-error";
import { type Cmd, resolveOrUsageExit } from "../shared";
import { auditAuthEvent } from "./auth-audit";

const NOTES = [
  "No grant is revoked or edited. The bound is read again at each code exchange, each refresh and each remembered consent.",
  "A grant that stops issuing: its next code exchange and every refresh are refused with invalid_grant (the refresh token is not consumed), its remembered consent is not reused, and the consent page then accepts only a vault inside the bound. It issues again if the bound later allows it.",
  "A grant that names no vault issues tokens for the one allowed vault while the bound holds exactly one, and stops while it holds several.",
  'Access tokens already issued are not revoked and work until they expire, except that managed review re-reads the bound on every call. To end them now: "reliquary-tc auth as grants revoke <grant id>".',
];

const shown = (vaults: readonly string[] | null): string =>
  vaults === null ? "unbounded" : vaults.join(", ");
const tokenVault = (vault: string | null): string =>
  vault === null ? "no vault claim (the server's default vault)" : `vault ${vault}`;
const whyNot = (i: Extract<Issuance, { issues: false }>, grantVault: string | null): string => {
  if (i.reason === "scopes") return "the account's allowed scopes leave it none";
  return grantVault === null
    ? "it names no vault and the bound does not hold exactly one"
    : `its vault ${grantVault} is outside the bound`;
};

function effectText(g: GrantVaultEffect): string {
  const { before, after } = g;
  if (after.issues) {
    if (g.effect === "unchanged")
      return `unchanged: keeps issuing tokens with ${tokenVault(after.vault)}`;
    if (before.issues)
      return `changes: tokens issued from now on carry ${tokenVault(after.vault)} instead of ${tokenVault(before.vault)}`;
    return `resumes issuing, with ${tokenVault(after.vault)}`;
  }
  const why = whyNot(after, g.vault);
  return before.issues ? `stops issuing: ${why}` : `does not issue now and still will not: ${why}`;
}

const grantLine = (g: GrantVaultEffect): string =>
  `grant ${g.id} client=${g.clientId} vault=${g.vault ?? "-"} persona=${g.persona ?? "-"} scope=${g.scope}: ${effectText(g)}`;

function refusalMessage(r: Extract<VaultsChange, { ok: false }>, username: string): string {
  if (!("vaults" in r)) {
    return r.reason === "unknown_user"
      ? `no enabled account named ${username}`
      : "--vaults needs at least one vault id (to remove the bound: auth as vaults clear)";
  }
  const ids = r.vaults.join(", ");
  return r.reason === "unknown_vault"
    ? `not a vault in this config: ${ids}`
    : `a vault id with a comma or white space cannot be stored as an allowed vault: ${ids}`;
}

function report(r: Extract<VaultsChange, { ok: true }>): { human: string; json: unknown } {
  const needsYes = !r.applied;
  const head = `account ${r.account.username}: allowed vaults ${shown(r.account.vaults)} -> ${shown(r.next)}`;
  const grants = r.grants.length > 0 ? r.grants.map(grantLine) : ["no live grants"];
  const tail = needsYes
    ? "NOT applied: this changes what a live grant issues. Repeat with --yes to apply."
    : "applied";
  return {
    human: [head, ...grants, ...NOTES, tail].join("\n"),
    json: {
      user: r.account.username,
      sub: r.account.sub,
      before: r.account.vaults,
      after: r.next,
      applied: r.applied,
      needsYes,
      grants: r.grants,
    },
  };
}

const showReport = (a: AccountVaults): { human: string; json: unknown } => ({
  human: `account ${a.username}: allowed vaults ${shown(a.vaults)}`,
  json: { user: a.username, sub: a.sub, vaults: a.vaults },
});

export async function runAuthAsVaults(cmd: Cmd<"auth">): Promise<void> {
  const cfg = resolveOrUsageExit(cmd.configPath);
  if (enabledAs(cfg.auth) === undefined) throw new CliError("auth.as is not enabled");
  const username = normalizeUsername(cmd.user ?? "");
  if (username === undefined) throw new CliError("--user must name an account");
  const out = (r: { human: string; json: unknown }): void => {
    process.stdout.write(cmd.json ? `${JSON.stringify(r.json, null, 2)}\n` : `${r.human}\n`);
  };
  mkdirSync(cfg.cacheDir, { recursive: true, mode: 0o700 });
  const store = await openOauthDb(cfg);
  let result: VaultsChange;
  try {
    if (cmd.sub === "as-vaults-show") {
      const account = readAccountVaults(store.db, username);
      if (account === undefined) throw new CliError(`no enabled account named ${username}`);
      out(showReport(account));
      return;
    }
    result = changeAccountVaults(store.db, {
      username,
      vaults: cmd.sub === "as-vaults-set" ? (cmd.vaults ?? []) : null,
      knownVaults: cfg.vaults.map((vault) => vault.id),
      confirmed: cmd.yes === true,
    });
  } finally {
    store.close();
  }
  if (!result.ok) throw new CliError(refusalMessage(result, username));
  out(report(result));
  if (!result.applied) {
    throw new CliError(
      "nothing was changed: this changes what a live grant issues (repeat with --yes)",
    );
  }
  await auditAuthEvent(cfg, "auth_account_vaults_changed");
}
