// The operator's way to set, read and clear `users.vaults_allowed` (the bound as-account.ts reads at
// every decision). Nothing here touches a grant row: the bound is re-read at the next code exchange,
// refresh and remembered consent, so this module only REPORTS what `applyBounds` will then decide for
// each live grant of the account, and writes the column in the same transaction as that report.
import { inWriteTransaction } from "../db/txn";
import type { Database } from "../db/types";
import {
  type AccountBounds,
  accountBounds,
  allowedList,
  applyBounds,
  reachableScopes,
} from "./as-account";
import { splitScope } from "./as-clients";

export interface AccountVaults {
  sub: string;
  username: string;
  /** Null = unbounded (SQL NULL). */
  vaults: string[] | null;
}

/** What a grant issues under one set of bounds: a token for `vault` (null = no vault claim), or nothing. */
export type Issuance =
  | { issues: true; vault: string | null }
  | { issues: false; reason: "vault" | "scopes" };

/**
 * `unchanged`: issues the same token vault before and after. `rebound`: still issues, for a different
 * vault. `stops`: issued before, refused after. `resumes`: the reverse. `blocked`: refused both ways.
 */
export type GrantEffect = "unchanged" | "rebound" | "stops" | "resumes" | "blocked";

/** The effects that change what a live grant issues, so the change needs confirming. */
const CONFIRMED_EFFECTS: ReadonlySet<GrantEffect> = new Set(["rebound", "stops", "resumes"]);

export interface GrantVaultEffect {
  id: string;
  clientId: string;
  scope: string;
  persona: string | null;
  vault: string | null;
  effect: GrantEffect;
  before: Issuance;
  after: Issuance;
}

export type VaultsChange =
  | { ok: false; reason: "unknown_user" | "empty" }
  | { ok: false; reason: "unknown_vault" | "unrepresentable"; vaults: string[] }
  | {
      ok: true;
      /** False only when a live grant's issuance would change and the change was not confirmed. */
      applied: boolean;
      account: AccountVaults;
      next: string[] | null;
      grants: GrantVaultEffect[];
    };

/** The enabled account named `username` and its allowed vaults, or undefined (unknown or disabled). */
export function readAccountVaults(db: Database, username: string): AccountVaults | undefined {
  const row = db
    .prepare(
      "SELECT sub, username, vaults_allowed AS allowed FROM users WHERE username = ? AND disabled_at IS NULL",
    )
    .get(username) as { sub: string; username: string; allowed: string | null } | undefined;
  if (row === undefined) return undefined;
  return { sub: row.sub, username: row.username, vaults: allowedList(row.allowed) ?? null };
}

/** A grant with a wildcard is judged by every scope inside it: a client may hold only `read:notes` of `read:*`. */
const issuance = (bounds: AccountBounds, scope: string, vault: string | null): Issuance => {
  const r = applyBounds(bounds, { scopes: reachableScopes(bounds, splitScope(scope)), vault });
  return r.ok ? { issues: true, vault: r.vault } : { issues: false, reason: r.reason };
};

function effectOf(before: Issuance, after: Issuance): GrantEffect {
  if (before.issues && after.issues) return before.vault === after.vault ? "unchanged" : "rebound";
  if (before.issues) return "stops";
  return after.issues ? "resumes" : "blocked";
}

/** Each live grant of `sub` under its current bounds and under `next` as the vault bound. */
function grantEffects(db: Database, sub: string, next: string[] | null): GrantVaultEffect[] {
  const current = accountBounds(db, sub) ?? {};
  const proposed: AccountBounds = {
    ...(current.scopes !== undefined ? { scopes: current.scopes } : {}),
    ...(next !== null ? { vaults: next } : {}),
  };
  const rows = db
    .prepare(
      `SELECT id, client_id AS clientId, scope, persona, vault FROM grants
        WHERE sub = ? AND revoked_at IS NULL ORDER BY created_at, rowid`,
    )
    .all(sub) as Pick<GrantVaultEffect, "id" | "clientId" | "scope" | "persona" | "vault">[];
  return rows.map((g) => {
    const before = issuance(current, g.scope, g.vault);
    const after = issuance(proposed, g.scope, g.vault);
    return { ...g, effect: effectOf(before, after), before, after };
  });
}

/** Why `vaults` cannot be stored as a bound, or undefined when it can. */
function refusal(
  vaults: readonly string[],
  known: readonly string[],
): Extract<VaultsChange, { ok: false }> | undefined {
  if (vaults.length === 0) return { ok: false, reason: "empty" };
  const unknown = vaults.filter((id) => !known.includes(id));
  if (unknown.length > 0) return { ok: false, reason: "unknown_vault", vaults: unknown };
  // The column is one comma-separated string: an id with a comma or white space would read back as others.
  const split = vaults.filter((id) => {
    const read = allowedList(id);
    return read?.length !== 1 || read[0] !== id;
  });
  return split.length > 0 ? { ok: false, reason: "unrepresentable", vaults: split } : undefined;
}

/**
 * Set (`vaults`: a non-empty list of configured vault ids) or clear (`null`) the allowed vaults of an
 * enabled account. The effect on the account's live grants is always returned. The column is written
 * unless a live grant would stop, resume or switch vault and `confirmed` is false. No grant row is
 * revoked or edited.
 */
export function changeAccountVaults(
  db: Database,
  input: {
    username: string;
    vaults: readonly string[] | null;
    knownVaults: readonly string[];
    confirmed: boolean;
  },
): VaultsChange {
  const next = input.vaults === null ? null : [...new Set(input.vaults)];
  const refused = next === null ? undefined : refusal(next, input.knownVaults);
  if (refused !== undefined) return refused;
  return inWriteTransaction(db, "as_operator", (): VaultsChange => {
    const account = readAccountVaults(db, input.username);
    if (account === undefined) return { ok: false, reason: "unknown_user" };
    const grants = grantEffects(db, account.sub, next);
    const applied = input.confirmed || grants.every((g) => !CONFIRMED_EFFECTS.has(g.effect));
    if (applied) {
      db.prepare("UPDATE users SET vaults_allowed = ? WHERE sub = ? AND disabled_at IS NULL").run(
        next === null ? null : next.join(","),
        account.sub,
      );
    }
    return { ok: true, applied, account, next, grants };
  });
}
