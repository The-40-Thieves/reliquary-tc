import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { addReviewerDesignation } from "../src/auth/as-reviewer-designations";
import type { Database } from "../src/db/types";
import type { CallerContext } from "../src/mcp/registry";

export const REVIEW_NOW = 1_800_000_000_000;
export const REVIEW_RESOURCE = "https://example.invalid/mcp";

type VaultRef = { id: string; root: string };

export function reviewedWriteConfig(dir: string, vault: VaultRef) {
  return ServerConfigSchema.parse({
    cacheDir: dir,
    vaults: [{ id: vault.id, path: vault.root, caseSensitive: true }],
    auth: {
      mode: "jwt",
      requireJti: true,
      resource: REVIEW_RESOURCE,
      as: {
        enabled: true,
        issuer: "https://example.invalid",
        clients: [
          { clientId: "writer", name: "Writer", redirectUris: ["https://writer.example/cb"] },
          { clientId: "reader", name: "Reader", redirectUris: ["https://reader.example/cb"] },
        ],
      },
    },
  });
}

export function seedReviewerDesignation(oauth: Database, sub: string, vaultId: string) {
  for (const [id, scope] of [
    ["writer", "read:notes write:notes"],
    ["reader", "read:notes"],
  ]) {
    oauth
      .prepare(
        `INSERT INTO grants (id, sub, client_id, redirect_uri, scope, resource, vault, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, sub, id, `https://${id}.example/cb`, scope, REVIEW_RESOURCE, vaultId, REVIEW_NOW);
  }
  const designation = addReviewerDesignation(oauth, {
    username: "operator",
    grantId: "writer",
    readGrantId: "reader",
    vaults: [vaultId],
    now: REVIEW_NOW,
  });
  if (!designation) throw new Error("fixture designation unavailable");
}

export function reviewedWriteCaller(
  sub: string,
  vaultId: string,
  clock: { now: number },
): Partial<CallerContext> {
  const caller = {
    callerSub: sub,
    clientId: "writer",
    grantId: "writer",
    vault: vaultId,
    resource: REVIEW_RESOURCE,
  };
  return {
    caller: sub,
    authenticated: true,
    authVerified: true,
    authClient: "writer",
    vaultBound: true,
    transport: "http",
    reviewDeliveryUnavailable: "delivery_unsupported",
    grantedScopes: new Set(["read:notes", "write:notes"]),
    reviewCaller: () => caller,
    now: () => clock.now,
  };
}
