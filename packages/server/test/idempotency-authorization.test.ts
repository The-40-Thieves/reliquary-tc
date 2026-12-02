import { expect, it } from "vitest";
import { FolderAcl } from "../src/acl";
import { provisionCacheDb } from "../src/db/provision";
import {
  claimOrReplay,
  finalizeIdempotency,
  readIdempotency,
} from "../src/mcp/registry/idempotency";
import { idempotencyAuthorization } from "../src/mcp/registry/idempotency-authorization";
import { openMemoryDb } from "./helpers";

const caller = {
  caller: "account",
  authenticated: true,
  grantedScopes: new Set(["read:notes", "write:notes"]),
  vaultId: "main",
};

it("canonicalizes the effective grant independently of scope ordering", () => {
  expect(
    idempotencyAuthorization({ ...caller, grantedScopes: new Set(["write:notes", "read:notes"]) }),
  ).toBe(idempotencyAuthorization(caller));
});

it("binds the result authorization to the effective scopes and verified client", () => {
  const original = idempotencyAuthorization({ ...caller, authClient: "client-a" });
  expect(idempotencyAuthorization({ ...caller, authClient: "client-b" })).not.toBe(original);
  expect(
    idempotencyAuthorization({
      ...caller,
      authClient: "client-a",
      grantedScopes: new Set(["write:notes"]),
    }),
  ).not.toBe(original);
});

it("binds the result authorization to folder policy", () => {
  const acl = new FolderAcl({
    readOnly: false,
    defaultScopes: [],
    rules: [],
    readPaths: ["notes/**"],
  });
  const other = new FolderAcl({
    readOnly: false,
    defaultScopes: [],
    rules: [],
    readPaths: ["archive/**"],
  });
  expect(idempotencyAuthorization({ ...caller, acl })).not.toBe(
    idempotencyAuthorization({ ...caller, acl: other }),
  );
});

it("retains the completed operation when result authorization cannot be established", () => {
  const db = openMemoryDb();
  provisionCacheDb(db);
  try {
    const owner = { vaultId: "main", principal: "account" };
    const claim = (authorization: string) =>
      claimOrReplay(db, owner, "key", "counter", "args", () => 1, 1000, 100, 1000, authorization);
    expect(claim("policy-a")).toEqual({ kind: "claimed" });
    finalizeIdempotency(db, owner, "key", "{}", 2, 2);
    const completed = readIdempotency(db, owner, "key");
    expect(() => claim("policy-b")).toThrow("cached result authorization cannot be established");
    expect(readIdempotency(db, owner, "key")).toEqual(completed);
    expect(claim("policy-a")).toMatchObject({ kind: "replay", outcome: "ok", data: {} });
  } finally {
    db.close();
  }
});
