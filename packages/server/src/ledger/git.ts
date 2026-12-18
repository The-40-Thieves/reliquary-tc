// The ledger's git operations through the companion plugin's Obsidian Git bridge, the same routes
// the git_* tools use. Status paths must be vault-relative: an older companion that reports repo
// paths cannot say whether only the ledger is staged, so anchoring refuses to commit through it.
import { z } from "zod";
import { bridgeTimeouts, type M4Deps, openBridge } from "../tools/m4/shared";
import type { LedgerGit } from "./anchor";

const GitStatus = z.object({
  paths_relative_to_vault: z.literal(true),
  staged: z.array(z.object({ path: z.string().optional() })).default([]),
});

/** The vault's git bridge, or why there is none (no companion, no Obsidian Git, headless vault). */
export function bridgeLedgerGit(deps: M4Deps, vaultId: string): LedgerGit | string {
  let client: ReturnType<typeof openBridge>["client"];
  try {
    client = openBridge(deps, vaultId, "git").client;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  const timeouts = () => bridgeTimeouts(deps, vaultId);
  return {
    async staged() {
      const result = await client.request<Record<string, unknown>>({
        method: "POST",
        path: "/git/status",
        plugin: "git",
        timeoutMs: timeouts().timeoutMs,
      });
      const status = GitStatus.safeParse(result);
      if (!status.success) {
        throw new Error(
          "the companion plugin's git status has no vault-relative paths; update the companion plugin inside Obsidian",
        );
      }
      return status.data.staged.flatMap((row) => (row.path ? [row.path] : []));
    },
    async stage(path) {
      await client.request({
        method: "POST",
        path: "/git/stage",
        body: { paths: [path] },
        plugin: "git",
        timeoutMs: timeouts().timeoutMs,
      });
    },
    async commit(message) {
      await client.request({
        method: "POST",
        path: "/git/commit",
        body: { message },
        plugin: "git",
        timeoutMs: timeouts().templaterTimeoutMs,
      });
    },
  };
}
