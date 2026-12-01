import { createHash } from "node:crypto";
import type { ToolVisibilityConfig } from "@the-40-thieves/reliquary-tc-shared";

/** A stable task ownership key for an AS grant, separate from the account principal. */
export function oauthTaskCaller(grant: {
  caller: string | null;
  clientId?: string | undefined;
  scopes: ReadonlySet<string>;
  persona?: string | undefined;
  toolVisibility?: ToolVisibilityConfig | undefined;
}): string {
  if (!grant.caller || !grant.clientId) throw new Error("OAuth task identity is incomplete");
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        grant.caller,
        grant.clientId,
        // Use a fixed code-unit order independent of host locale.
        [...grant.scopes].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        grant.persona ?? null,
        grant.toolVisibility ?? null,
      ]),
    )
    .digest("hex");
  return `internal:oauth-task:${digest}`;
}
