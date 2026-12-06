import { randomUUID } from "node:crypto";
import { grantsAll, type ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import type { FolderAcl } from "../acl";
import { inWriteTransaction } from "../db/txn";
import type { Database } from "../db/types";
import { callerMayReadNote } from "../vault/cas";
import { accountBounds, narrowScopes } from "./as-account";
import { readCurrentAsClient } from "./as-cimd";
import { redirectUriAllowed } from "./as-clients";
import type { ReviewCallerIdentity } from "./as-review-identity";

interface ReviewerDesignation {
  id: string;
  operatorSub: string;
  grantId: string;
  readGrantId: string;
  callerSub: string;
  clientId: string;
  vault: string;
  operation: "write_note";
  createdAt: number;
  revokedAt: number | null;
}

const columns = `id, operator_sub AS operatorSub, grant_id AS grantId, read_grant_id AS readGrantId, caller_sub AS callerSub,
  client_id AS clientId, vault, operation, created_at AS createdAt, revoked_at AS revokedAt`;

export function listReviewerDesignations(db: Database, all: boolean): ReviewerDesignation[] {
  return db
    .prepare(
      `SELECT ${columns} FROM reviewer_designations ${all ? "" : "WHERE revoked_at IS NULL"} ORDER BY created_at, id`,
    )
    .all() as ReviewerDesignation[];
}

/** Resolve administrative metadata only; ambiguous assignments are not selected. */
export function singleReviewerDesignation(
  db: Database,
  caller: ReviewCallerIdentity,
): ReviewerDesignation | undefined {
  const rows = db
    .prepare(
      `SELECT ${columns} FROM reviewer_designations
       WHERE grant_id = ? AND caller_sub = ? AND client_id = ? AND vault = ?
         AND operation = 'write_note' AND revoked_at IS NULL LIMIT 2`,
    )
    .all(caller.grantId, caller.callerSub, caller.clientId, caller.vault) as ReviewerDesignation[];
  return rows.length === 1 ? rows[0] : undefined;
}

/** Administrative metadata only. Independent reviewer/path authorization remains required. */
export function addReviewerDesignation(
  db: Database,
  input: {
    username: string;
    grantId: string;
    readGrantId: string;
    vaults: readonly string[];
    now: number;
  },
): ReviewerDesignation | undefined {
  return inWriteTransaction(db, "as_grants", () => {
    const operator = db
      .prepare("SELECT sub FROM users WHERE username = ? AND disabled_at IS NULL")
      .get(input.username) as { sub: string } | undefined;
    const grant = db
      .prepare(
        "SELECT sub, client_id AS clientId, scope, vault, resource FROM grants WHERE id = ? AND revoked_at IS NULL",
      )
      .get(input.grantId) as
      | { sub: string; clientId: string; scope: string; vault: string | null; resource: string }
      | undefined;
    if (!operator || !grant?.vault || !input.vaults.includes(grant.vault)) return undefined;
    // The same pair reviewerReadPolicyMatches requires, so a recorded designation can take effect.
    if (!grantsAll(grant.scope.split(/\s+/), ["read:notes", "write:notes"])) return undefined;
    if (input.readGrantId === input.grantId) return undefined;
    const reader = db
      .prepare(
        `SELECT id FROM grants WHERE id = ? AND sub = ? AND vault = ? AND resource = ?
           AND scope = 'read:notes' AND persona IS NULL AND revoked_at IS NULL`,
      )
      .get(input.readGrantId, operator.sub, grant.vault, grant.resource);
    if (!reader) return undefined;
    const reviewer = accountBounds(db, operator.sub);
    const caller = accountBounds(db, grant.sub);
    if (!reviewer || !caller) return undefined;
    if (reviewer.vaults !== undefined && !reviewer.vaults.includes(grant.vault)) return undefined;
    if (caller.vaults !== undefined && !caller.vaults.includes(grant.vault)) return undefined;
    if (narrowScopes(reviewer, ["read:notes"]).length === 0) return undefined;
    if (narrowScopes(caller, ["read:notes", "write:notes"]).length !== 2) return undefined;
    return insertReviewerDesignation(
      db,
      input,
      operator.sub,
      grant.sub,
      grant.clientId,
      grant.vault,
    );
  });
}

function insertReviewerDesignation(
  db: Database,
  input: { grantId: string; readGrantId: string; now: number },
  operatorSub: string,
  grantSub: string,
  clientId: string,
  vault: string,
): ReviewerDesignation | undefined {
  const existing = db
    .prepare(
      `SELECT ${columns} FROM reviewer_designations
        WHERE operator_sub = ? AND grant_id = ? AND vault = ? AND operation = 'write_note'
          AND revoked_at IS NULL`,
    )
    .get(operatorSub, input.grantId, vault) as ReviewerDesignation | undefined;
  if (existing) return existing.readGrantId === input.readGrantId ? existing : undefined;
  const count = db.prepare("SELECT COUNT(*) AS n FROM reviewer_designations").get() as {
    n: number;
  };
  if (count.n >= 10_000) return undefined;
  const id = randomUUID();
  return db
    .prepare(
      `INSERT INTO reviewer_designations
        (id, operator_sub, grant_id, read_grant_id, caller_sub, client_id, vault, operation, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'write_note', ?) RETURNING ${columns}`,
    )
    .get(id, operatorSub, input.grantId, input.readGrantId, grantSub, clientId, vault, input.now) as
    | ReviewerDesignation
    | undefined;
}

/** Preserve the administrative history; repeated revocation leaves the original timestamp intact. */
export function revokeReviewerDesignation(
  db: Database,
  id: string,
  now: number,
): ReviewerDesignation | undefined {
  return db
    .prepare(
      `UPDATE reviewer_designations SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?
        RETURNING ${columns}`,
    )
    .get(now, id) as ReviewerDesignation | undefined;
}

/** Read-only policy inspection. Neither authenticates an operator nor authorizes content access.
 *  The caller must supply server-resolved vault policy, never a browser-supplied ACL. */
export function reviewerReadPolicyMatches(
  db: Database,
  input: {
    designationId: string;
    operatorSub: string;
    caller: ReviewCallerIdentity;
    root: string;
    path: string;
    acl: FolderAcl;
    as: NonNullable<ServerConfig["auth"]["as"]>;
    now: number;
  },
): boolean {
  const { caller, operatorSub } = input;
  if (!input.acl) return false;
  try {
    const match = readReviewerPairMatch(db, input.designationId, operatorSub, caller);
    if (!match || !grantsAll(match.scope.split(/\s+/), ["read:notes", "write:notes"])) return false;
    if (!reviewerClientsAllow(db, input.as, caller, match, input.now)) return false;
    if (!reviewerBoundsAllow(db, operatorSub, caller)) return false;
    return callerMayReadNote(
      { acl: input.acl, grantedScopes: ["read:notes"] },
      input.root,
      input.path,
    );
  } catch {
    return false;
  }
}

type ReviewerPairMatch = {
  scope: string;
  writerRedirect: string;
  readerClient: string;
  readerRedirect: string;
};

function readReviewerPairMatch(
  db: Database,
  designationId: string,
  operatorSub: string,
  caller: ReviewCallerIdentity,
): ReviewerPairMatch | undefined {
  return db
    .prepare(
      `SELECT writer.scope, writer.redirect_uri AS writerRedirect,
              reader.client_id AS readerClient, reader.redirect_uri AS readerRedirect
        FROM reviewer_designations d
        JOIN grants writer ON writer.id = d.grant_id
        JOIN grants reader ON reader.id = d.read_grant_id
        WHERE d.id = ? AND d.revoked_at IS NULL AND d.operation = 'write_note'
          AND d.operator_sub = ? AND d.grant_id = ? AND d.caller_sub = ?
          AND d.client_id = ? AND d.vault = ?
          AND writer.revoked_at IS NULL AND writer.sub = d.caller_sub
          AND writer.client_id = d.client_id AND writer.vault = d.vault AND writer.resource = ?
          AND reader.revoked_at IS NULL AND reader.sub = d.operator_sub
          AND reader.vault = d.vault AND reader.resource = writer.resource
          AND reader.scope = 'read:notes' AND reader.persona IS NULL`,
    )
    .get(
      designationId,
      operatorSub,
      caller.grantId,
      caller.callerSub,
      caller.clientId,
      caller.vault,
      caller.resource,
    ) as ReviewerPairMatch | undefined;
}

function reviewerClientsAllow(
  db: Database,
  as: NonNullable<ServerConfig["auth"]["as"]>,
  caller: ReviewCallerIdentity,
  match: ReviewerPairMatch,
  now: number,
): boolean {
  const writerClient = readCurrentAsClient(db, as, caller.clientId, now);
  const readerClient = readCurrentAsClient(db, as, match.readerClient, now);
  if (!writerClient || !readerClient) return false;
  return (
    redirectUriAllowed(writerClient.redirectUris, match.writerRedirect) &&
    redirectUriAllowed(readerClient.redirectUris, match.readerRedirect)
  );
}

function reviewerBoundsAllow(
  db: Database,
  operatorSub: string,
  caller: ReviewCallerIdentity,
): boolean {
  const readerBounds = accountBounds(db, operatorSub);
  const writerBounds = accountBounds(db, caller.callerSub);
  if (!readerBounds || !writerBounds) return false;
  if (readerBounds.vaults !== undefined && !readerBounds.vaults.includes(caller.vault))
    return false;
  if (writerBounds.vaults !== undefined && !writerBounds.vaults.includes(caller.vault))
    return false;
  if (!narrowScopes(readerBounds, ["read:notes"]).length) return false;
  return narrowScopes(writerBounds, ["read:notes", "write:notes"]).length === 2;
}
