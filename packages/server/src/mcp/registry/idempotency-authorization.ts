import { createHash } from "node:crypto";
import { canonicalJson } from "../../hash";
import type { CallerContext } from "./types";

type ReplayCaller = Pick<
  CallerContext,
  | "caller"
  | "authenticated"
  | "authClient"
  | "authVerified"
  | "grantedScopes"
  | "vaultId"
  | "vaultBound"
  | "persona"
  | "toolVisibility"
  | "transport"
  | "acl"
>;

/** Bind a result to the effective grant, not the mutation's ownership namespace. */
export function idempotencyAuthorization(ctx: ReplayCaller, root?: string): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        version: 1,
        caller: ctx.caller,
        authenticated: ctx.authenticated,
        verified: ctx.authVerified === true,
        client: ctx.authClient,
        // Keep the fingerprint stable across hosts with different locales.
        scopes: [...ctx.grantedScopes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        vault: ctx.vaultId,
        bound: ctx.vaultBound === true,
        root,
        persona: ctx.persona,
        visibility: ctx.toolVisibility,
        transport: ctx.transport,
        acl: ctx.acl?.fingerprint(ctx.grantedScopes),
        protectsSchemaFiles: ctx.acl?.protectsSchemaFiles === true,
      }),
    )
    .digest("hex");
}
