// `reliquary-tc auth as scopes show|set|clear`: the operator's control of one account's allowed
// scopes (`users.scopes_allowed` in oauth.db), the upper bound every consent, code exchange and
// refresh re-reads, and the list that must name `admin:board` before the account may decide held
// board writes in the browser. Same authorization boundary as the other `auth as` commands: write
// access to `<cacheDir>` is the credential. It revokes and edits no grant; it prints what the new
// bound does to each live grant and refuses, without `--yes`, a change to what one issues.
import { mkdirSync } from "node:fs";
import { grantsScope } from "@the-40-thieves/reliquary-tc-shared";
import {
  type AccountScopes,
  changeAccountScopes,
  type GrantScopeEffect,
  readAccountScopes,
  type ScopesChange,
} from "../../auth/as-account-scopes";
import { splitScope } from "../../auth/as-clients";
import { enabledAs } from "../../auth/as-metadata";
import { normalizeUsername } from "../../auth/as-operator-store";
import { boundAllowsBoardReview } from "../../auth/board-review";
import { openOauthDb } from "../../auth/oauth-db";
import { CliError } from "../cli-error";
import { type Cmd, resolveOrUsageExit } from "../shared";
import { auditAuthEvent } from "./auth-audit";

/** The command reads oauth.db only, so it cannot tell whether a running server has the board pages. */
const BOARD_NOTE =
  "Deciding held board writes in the browser needs admin:board named in the list: neither a wildcard nor an unbounded account is enough. The list *,admin:board allows it and limits no grant. Naming it only opts the account in: the board pages can be used only while the server serves them.";

const NOTES = [
  "The list is an upper bound on every grant of the account. It adds no scope to any grant.",
  "A wildcard scope is issued as it is only when the bound holds all of it. Where the bound holds a part, that part is issued only where the sign-in or the refresh names it: a refresh that names no scope, with a token that holds only the wildcard, is refused with invalid_grant.",
  "No grant is revoked or edited. The bound is read again at each code exchange, each refresh and each remembered consent. A refresh token holds only the scopes of its own sign-in: it issues what the bound leaves of those and stops when that is nothing, even where its grant goes on.",
  "A grant that stops issuing: its next code exchange and every refresh are refused with invalid_grant (the refresh token is not consumed). It issues again if the bound later allows it.",
  BOARD_NOTE,
  'Access tokens already issued are not revoked and work until they expire, except that managed review re-reads the bound on every call. To end them now: "reliquary-tc auth as grants revoke <grant id>".',
];

const shown = (scopes: readonly string[] | null): string =>
  scopes === null ? "unbounded" : scopes.join(", ");

/**
 * What a grant's tokens carry: the scopes written on it that the bound holds are issued unasked, any
 * other part of one of its wildcards only on request.
 */
function issuedText(grantScope: string, scopes: readonly string[]): string {
  const whole = splitScope(grantScope).filter((s) => grantsScope(scopes, s));
  const parts = scopes.filter((s) => !grantsScope(whole, s));
  return [
    ...(whole.length > 0 ? [whole.join(" ")] : []),
    ...(parts.length > 0
      ? [`${parts.join(" ")} only where the sign-in or the refresh names it`]
      : []),
  ].join(", and ");
}

function effectText(g: GrantScopeEffect): string {
  const { after } = g;
  if (!after.issues) {
    const why =
      after.reason === "vault"
        ? "the account's allowed vaults do not permit it"
        : "the allowed scopes leave it none";
    return g.effect === "stops"
      ? `stops issuing: ${why}`
      : `does not issue now and still will not: ${why}`;
  }
  const scopes = issuedText(g.scope, after.scopes);
  if (g.effect === "unchanged") return `unchanged: keeps issuing ${scopes}`;
  if (g.effect === "resumes") return `resumes issuing, with ${scopes}`;
  const changes = [
    ...(g.lost.length > 0 ? [`loses ${g.lost.join(" ")}`] : []),
    ...(g.gained.length > 0 ? [`regains ${g.gained.join(" ")}`] : []),
  ];
  return `${changes.join(" and ")}: tokens issued from now on carry ${scopes}`;
}

/** One line per grant: control characters in a client's own values are shown as escapes. */
const grantLine = (g: GrantScopeEffect): string =>
  `grant ${g.id} client=${g.clientId} vault=${g.vault ?? "-"} persona=${g.persona ?? "-"} scope=${g.scope}: ${effectText(g)}`.replace(
    /\p{C}/gu,
    (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`,
  );

function refusalMessage(r: Extract<ScopesChange, { ok: false }>, username: string): string {
  if (!("scopes" in r)) {
    return r.reason === "unknown_user"
      ? `no enabled account named ${username}`
      : "--scopes needs at least one scope (to remove the bound: auth as scopes clear)";
  }
  const named = r.scopes.map((s) => JSON.stringify(s)).join(", ");
  return `cannot be an allowed scope: ${named} (use a full scope such as read:notes, a whole family such as write:*, or *)`;
}

const yesNo = (scopes: readonly string[] | null): string =>
  boundAllowsBoardReview(scopes) ? "yes" : "no";
const NAMES_BOARD = "names admin:board, which deciding held board writes in the browser needs:";

function report(r: Extract<ScopesChange, { ok: true }>): { human: string; json: unknown } {
  const { account, next, applied, grants } = r;
  const lines = [
    `account ${account.username}: allowed scopes ${shown(account.scopes)} -> ${shown(next)}`,
    `${NAMES_BOARD} ${yesNo(account.scopes)} -> ${yesNo(next)}`,
    ...(grants.length > 0 ? grants.map(grantLine) : ["no live grants"]),
    ...NOTES,
    applied
      ? "applied"
      : "NOT applied: this changes what a live grant issues. Repeat with --yes to apply.",
  ];
  return {
    human: lines.join("\n"),
    json: {
      user: account.username,
      sub: account.sub,
      before: account.scopes,
      after: next,
      applied,
      needsYes: !applied,
      namesAdminBoard: {
        before: boundAllowsBoardReview(account.scopes),
        after: boundAllowsBoardReview(next),
      },
      grants,
    },
  };
}

const showReport = (a: AccountScopes): { human: string; json: unknown } => ({
  human: `account ${a.username}: allowed scopes ${shown(a.scopes)}\n${NAMES_BOARD} ${yesNo(a.scopes)}\n${BOARD_NOTE}`,
  json: {
    user: a.username,
    sub: a.sub,
    scopes: a.scopes,
    namesAdminBoard: boundAllowsBoardReview(a.scopes),
  },
});

export async function runAuthAsScopes(cmd: Cmd<"auth">): Promise<void> {
  const cfg = resolveOrUsageExit(cmd.configPath);
  if (enabledAs(cfg.auth) === undefined) throw new CliError("auth.as is not enabled");
  const username = normalizeUsername(cmd.user ?? "");
  if (username === undefined) throw new CliError("--user must name an account");
  const out = (r: { human: string; json: unknown }): void => {
    process.stdout.write(cmd.json ? `${JSON.stringify(r.json, null, 2)}\n` : `${r.human}\n`);
  };
  mkdirSync(cfg.cacheDir, { recursive: true, mode: 0o700 });
  const store = await openOauthDb(cfg);
  let result: ScopesChange;
  try {
    if (cmd.sub === "as-scopes-show") {
      const account = readAccountScopes(store.db, username);
      if (account === undefined) throw new CliError(`no enabled account named ${username}`);
      out(showReport(account));
      return;
    }
    result = changeAccountScopes(store.db, {
      username,
      scopes: cmd.sub === "as-scopes-set" ? (cmd.scopes ?? []) : null,
      confirmed: cmd.yes === true,
    });
  } finally {
    store.close();
  }
  if (!result.ok) throw new CliError(refusalMessage(result, username));
  // Recorded before the report: a closed standard output can end the process, and a second run finds
  // nothing left to change and records nothing.
  if (result.applied && result.differs) await auditAuthEvent(cfg, "auth_account_scopes_changed");
  out(report(result));
  if (!result.applied) {
    throw new CliError(
      "nothing was changed: this changes what a live grant issues (repeat with --yes)",
    );
  }
}
