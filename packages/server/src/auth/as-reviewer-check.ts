// A per-condition report on one reviewer designation for the operator's shell. It reads the same
// rows the live rule (reviewerReadPolicyMatches) reads and decides nothing: a passing report is
// not an authorization, and no review is approved, declined or prepared from here.
import { grantsAll, type ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import type { Database } from "../db/types";
import { accountBounds, narrowScopes } from "./as-account";
import { readCurrentAsClient } from "./as-cimd";
import { redirectUriAllowed, sameResource, splitScope } from "./as-clients";
import type { ReviewCallerIdentity } from "./as-review-identity";

export interface ReviewerCondition {
  name: string;
  result: "pass" | "fail" | "skipped";
  detail: string;
}

interface GrantRow {
  sub: string;
  clientId: string;
  redirectUri: string;
  scope: string;
  resource: string;
  vault: string | null;
  persona: string | null;
  revokedAt: number | null;
}

interface DesignationRow {
  id: string;
  operatorSub: string;
  grantId: string;
  readGrantId: string;
  callerSub: string;
  clientId: string;
  vault: string;
  revokedAt: number | null;
}

export interface ReviewerCheck {
  conditions: ReviewerCondition[];
  /** Present when the designation and its requesting grant were found. */
  caller?: ReviewCallerIdentity;
  operatorSub?: string;
}

type Deps = {
  as: NonNullable<ServerConfig["auth"]["as"]>;
  resource: string | undefined;
  vaults: readonly string[];
  now: number;
};
type Test = [name: string, detail: string, ok: (() => boolean) | undefined];

const grantOf = (db: Database, id: string): GrantRow | undefined =>
  db
    .prepare(
      `SELECT sub, client_id AS clientId, redirect_uri AS redirectUri, scope, resource, vault,
              persona, revoked_at AS revokedAt FROM grants WHERE id = ?`,
    )
    .get(id) as GrantRow | undefined;

function clientCurrent(db: Database, deps: Deps, grant: GrantRow): boolean {
  const client = readCurrentAsClient(db, deps.as, grant.clientId, deps.now);
  return client !== undefined && redirectUriAllowed(client.redirectUris, grant.redirectUri);
}

function accountAllows(db: Database, sub: string, vault: string, scopes: string[]): boolean {
  const bounds = accountBounds(db, sub);
  if (!bounds) return false;
  if (bounds.vaults !== undefined && !bounds.vaults.includes(vault)) return false;
  return narrowScopes(bounds, scopes).length === scopes.length;
}

function activeForCaller(db: Database, d: DesignationRow): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS n FROM reviewer_designations
       WHERE grant_id = ? AND caller_sub = ? AND client_id = ? AND vault = ?
         AND operation = 'write_note' AND revoked_at IS NULL`,
    )
    .get(d.grantId, d.callerSub, d.clientId, d.vault) as { n: number };
  return row.n;
}

function writerTests(db: Database, deps: Deps, d: DesignationRow, w: GrantRow | undefined): Test[] {
  const live = w !== undefined && w.revokedAt === null ? w : undefined;
  const need = <T>(test: (grant: GrantRow) => T) => (live ? () => test(live) : undefined);
  return [
    ["requesting_grant_live", "the requesting grant exists and is not revoked", () => !!live],
    [
      "requesting_grant_matches",
      "the requesting grant still has the designation's account, client and vault",
      need((g) => g.sub === d.callerSub && g.clientId === d.clientId && g.vault === d.vault),
    ],
    [
      "requesting_grant_scopes",
      "the requesting grant holds read:notes and write:notes",
      need((g) => grantsAll(splitScope(g.scope), ["read:notes", "write:notes"])),
    ],
    [
      "requesting_grant_resource",
      "the requesting grant is for this server's auth.resource",
      need((g) => deps.resource !== undefined && sameResource(g.resource, deps.resource)),
    ],
    [
      "requesting_client_current",
      "the requesting client is still registered with the grant's redirect",
      need((g) => clientCurrent(db, deps, g)),
    ],
    [
      "caller_account",
      "the caller's account is enabled and allows the vault and both note scopes",
      () => accountAllows(db, d.callerSub, d.vault, ["read:notes", "write:notes"]),
    ],
  ];
}

function readerTests(
  db: Database,
  deps: Deps,
  d: DesignationRow,
  w: GrantRow | undefined,
  r: GrantRow | undefined,
): Test[] {
  const live = r !== undefined && r.revokedAt === null ? r : undefined;
  const need = <T>(test: (grant: GrantRow) => T) => (live ? () => test(live) : undefined);
  return [
    ["read_grant_live", "the reviewer's read grant exists and is not revoked", () => !!live],
    [
      "read_grant_matches",
      "the read grant belongs to the reviewer, for the same vault and resource",
      need((g) => g.sub === d.operatorSub && g.vault === d.vault && g.resource === w?.resource),
    ],
    [
      "read_grant_read_only",
      "the read grant's scope is exactly read:notes",
      need((g) => g.scope === "read:notes"),
    ],
    ["read_grant_no_persona", "the read grant carries no persona", need((g) => g.persona === null)],
    [
      "read_client_current",
      "the reviewer's client is still registered with the grant's redirect",
      need((g) => clientCurrent(db, deps, g)),
    ],
    [
      "operator_account",
      "the reviewer's account is enabled and allows the vault and read:notes",
      () => accountAllows(db, d.operatorSub, d.vault, ["read:notes"]),
    ],
  ];
}

const settle = ([name, detail, ok]: Test): ReviewerCondition => ({
  name,
  detail,
  result: ok === undefined ? "skipped" : ok() ? "pass" : "fail",
});

const NO_DESIGNATION: DesignationRow = {
  id: "",
  operatorSub: "",
  grantId: "",
  readGrantId: "",
  callerSub: "",
  clientId: "",
  vault: "",
  revokedAt: null,
};

const designationOf = (db: Database, id: string): DesignationRow | undefined =>
  db
    .prepare(
      `SELECT id, operator_sub AS operatorSub, grant_id AS grantId, read_grant_id AS readGrantId,
              caller_sub AS callerSub, client_id AS clientId, vault, revoked_at AS revokedAt
       FROM reviewer_designations WHERE id = ? AND operation = 'write_note'`,
    )
    .get(id) as DesignationRow | undefined;

function designationTests(
  db: Database,
  deps: Deps,
  d: DesignationRow | undefined,
): { head: Test[]; single: Test } {
  const found = <T>(test: (row: DesignationRow) => T) => (d ? () => test(d) : undefined);
  return {
    head: [
      ["designation_recorded", "a designation with this id is recorded", () => d !== undefined],
      [
        "designation_active",
        "the designation is not revoked",
        found((row) => row.revokedAt === null),
      ],
      [
        "vault_configured",
        "the designation's vault is a vault of this config",
        found((row) => deps.vaults.includes(row.vault)),
      ],
    ],
    single: [
      "single_designation",
      "it is the only active designation for this caller, client and vault",
      found((row) => activeForCaller(db, row) === 1),
    ],
  };
}

/** Every condition is reported, so one run names all that is wrong. */
export function checkReviewerDesignation(db: Database, id: string, deps: Deps): ReviewerCheck {
  const d = designationOf(db, id);
  const writer = d ? grantOf(db, d.grantId) : undefined;
  const reader = d ? grantOf(db, d.readGrantId) : undefined;
  const { head, single } = designationTests(db, deps, d);
  // Without a designation the grant conditions keep their names and are reported as skipped.
  const pair: Test[] = [
    ...writerTests(db, deps, d ?? NO_DESIGNATION, writer),
    ...readerTests(db, deps, d ?? NO_DESIGNATION, writer, reader),
  ].map(([name, detail, ok]) => [name, detail, d ? ok : undefined]);
  const conditions = [...head, ...pair, single].map(settle);
  if (!d || !writer) return { conditions };
  return {
    conditions,
    operatorSub: d.operatorSub,
    caller: {
      grantId: d.grantId,
      callerSub: d.callerSub,
      clientId: d.clientId,
      vault: d.vault,
      resource: deps.resource ?? writer.resource,
    },
  };
}
