// The operator's way to set, read and clear `users.scopes_allowed` (the bound as-account.ts reads at
// every decision). The list is an UPPER BOUND on every grant of the account, never an addition to one:
// naming only `admin:board` leaves the account's other clients nothing. As in as-account-vaults.ts, no
// grant row is touched: this module reports what `applyBounds` will then decide for each live grant and
// writes the column in the same transaction as that report.
import { grantsScope, isQualifiedScope, parseScope } from "@the-40-thieves/reliquary-tc-shared";
import { inWriteTransaction } from "../db/txn";
import type { Database } from "../db/types";
import { type AccountBounds, accountBounds, allowedList, applyBounds } from "./as-account";
import { splitScope } from "./as-clients";

export interface AccountScopes {
  sub: string;
  username: string;
  /** Null = unbounded (SQL NULL). */
  scopes: string[] | null;
}

/**
 * What a grant can issue under one set of bounds: tokens with `scopes` or less, or nothing. A scope
 * that is not on the grant row lies inside one of its wildcards, and is issued only where the sign-in
 * or the refresh names it.
 */
type ScopeIssuance =
  | { issues: true; scopes: string[] }
  | { issues: false; reason: "vault" | "scopes" };

/**
 * `unchanged`: issues the same scopes before and after. `narrows`: still issues, without a scope it had
 * (it may regain another). `widens`: issues what it did and more. `stops`: issued before, refused after.
 * `resumes`: the reverse. `blocked`: refused both ways.
 */
type ScopeEffect = "unchanged" | "narrows" | "widens" | "stops" | "resumes" | "blocked";

/** The effects that leave what a live grant issues as it is, so the change needs no confirming. */
const QUIET_EFFECTS: ReadonlySet<ScopeEffect> = new Set(["unchanged", "blocked"]);

export interface GrantScopeEffect {
  id: string;
  clientId: string;
  scope: string;
  persona: string | null;
  vault: string | null;
  effect: ScopeEffect;
  /** Scopes the grant can issue now and will not. */
  lost: string[];
  /** Scopes the grant cannot issue now and will. */
  gained: string[];
  before: ScopeIssuance;
  after: ScopeIssuance;
}

export type ScopesChange =
  | { ok: false; reason: "unknown_user" | "empty" }
  | { ok: false; reason: "bad_scope"; scopes: string[] }
  | {
      ok: true;
      /** False only when a live grant's scopes would change and the change was not confirmed. */
      applied: boolean;
      account: AccountScopes;
      next: string[] | null;
      /** Does the proposed list differ from the stored one? */
      differs: boolean;
      grants: GrantScopeEffect[];
    };

/** The enabled account named `username` and its allowed scopes, or undefined (unknown or disabled). */
export function readAccountScopes(db: Database, username: string): AccountScopes | undefined {
  const row = db
    .prepare(
      "SELECT sub, username, scopes_allowed AS allowed FROM users WHERE username = ? AND disabled_at IS NULL",
    )
    .get(username) as { sub: string; username: string; allowed: string | null } | undefined;
  if (row === undefined) return undefined;
  return { sub: row.sub, username: row.username, scopes: allowedList(row.allowed) ?? null };
}

/**
 * Can `scope` stand in the bound? Only `*`, a whole family (`read:*`) or one fully-qualified scope. A
 * bare family name, a partial wildcard (`read:no*`, which `grantsScope` would compare literally) and
 * whatever would not read back as this one entry of the comma-separated column are refused.
 */
function isBoundScope(scope: string): boolean {
  if (scope === "*") return true;
  if (!isQualifiedScope(scope) || /[,\p{C}]/u.test(scope)) return false;
  const { resource } = parseScope(scope);
  return resource === "*" || !resource.includes("*");
}

function effectOf(before: ScopeIssuance, after: ScopeIssuance, lost: string[], gained: string[]) {
  if (before.issues && after.issues) {
    if (lost.length > 0) return "narrows";
    return gained.length > 0 ? "widens" : "unchanged";
  }
  if (before.issues) return "stops";
  return after.issues ? "resumes" : "blocked";
}

/** `scopes` without each one that another entry covers (`read:notes` beside `read:*`). */
const widest = (scopes: readonly string[]): string[] =>
  scopes.filter(
    (s, i) =>
      !scopes.some(
        (other, j) => j !== i && grantsScope([other], s) && (j < i || !grantsScope([s], other)),
      ),
  );

/** What two scopes both cover, as a list of at most one: `*:notes` and `read:*` share `read:notes`. */
function shared(a: string, b: string): string[] {
  if (grantsScope([b], a)) return [a];
  if (grantsScope([a], b)) return [b];
  const [x, y] = [parseScope(a), parseScope(b)];
  if (x.family === "*" && y.resource === "*") return [`${y.family}:${x.resource}`];
  if (y.family === "*" && x.resource === "*") return [`${x.family}:${y.resource}`];
  return [];
}

/**
 * The widest scopes a token of a grant with `scopes` can carry under `bounds`. A sign-in that reuses
 * the consent, or a refresh that names `scope`, may hold less than the grant row says (`read:notes` of
 * `read:*`), so every part the grant and the bound share counts, not only the scopes either one lists.
 */
function reachable({ scopes: allowed }: AccountBounds, scopes: readonly string[]): string[] {
  if (allowed === undefined) return widest(scopes);
  return widest(scopes.flatMap((s) => allowed.flatMap((bound) => shared(s, bound))));
}

/** Each live grant of `sub` under its current bounds and under `next` as the scope bound. */
function grantEffects(db: Database, sub: string, next: string[] | null): GrantScopeEffect[] {
  const current = accountBounds(db, sub) ?? {};
  const proposed: AccountBounds = {
    ...(current.vaults !== undefined ? { vaults: current.vaults } : {}),
    ...(next !== null ? { scopes: next } : {}),
  };
  const rows = db
    .prepare(
      `SELECT id, client_id AS clientId, scope, persona, vault FROM grants
        WHERE sub = ? AND revoked_at IS NULL ORDER BY created_at, rowid`,
    )
    .all(sub) as Pick<GrantScopeEffect, "id" | "clientId" | "scope" | "persona" | "vault">[];
  return rows.map((g) => {
    const issued = (bounds: AccountBounds): ScopeIssuance => {
      const scopes = reachable(bounds, splitScope(g.scope));
      const r = applyBounds(bounds, { scopes, vault: g.vault });
      return r.ok ? { issues: true, scopes: r.scopes } : { issues: false, reason: r.reason };
    };
    const before = issued(current);
    const after = issued(proposed);
    const had = before.issues ? before.scopes : [];
    const has = after.issues ? after.scopes : [];
    const lost = had.filter((s) => !grantsScope(has, s));
    const gained = has.filter((s) => !grantsScope(had, s));
    return { ...g, effect: effectOf(before, after, lost, gained), lost, gained, before, after };
  });
}

/**
 * Set (`scopes`: a non-empty list) or clear (`null`) the allowed scopes of an enabled account. The
 * effect on the account's live grants is always returned. The column is written unless a live grant
 * would lose or regain a scope, stop or resume and `confirmed` is false. No grant row is revoked or
 * edited.
 */
export function changeAccountScopes(
  db: Database,
  input: { username: string; scopes: readonly string[] | null; confirmed: boolean },
): ScopesChange {
  const next = input.scopes === null ? null : [...new Set(input.scopes)];
  if (next?.length === 0) return { ok: false, reason: "empty" };
  const bad = (next ?? []).filter((s) => !isBoundScope(s));
  if (bad.length > 0) return { ok: false, reason: "bad_scope", scopes: bad };
  return inWriteTransaction(db, "as_operator", (): ScopesChange => {
    const account = readAccountScopes(db, input.username);
    if (account === undefined) return { ok: false, reason: "unknown_user" };
    const grants = grantEffects(db, account.sub, next);
    const applied = input.confirmed || grants.every((g) => QUIET_EFFECTS.has(g.effect));
    if (applied) {
      db.prepare("UPDATE users SET scopes_allowed = ? WHERE sub = ? AND disabled_at IS NULL").run(
        next === null ? null : next.join(","),
        account.sub,
      );
    }
    const differs = JSON.stringify(account.scopes) !== JSON.stringify(next);
    return { ok: true, applied, account, next, differs, grants };
  });
}
