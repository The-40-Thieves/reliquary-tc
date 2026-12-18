// The ledger's git operations through the companion plugin's Obsidian Git bridge, the same routes
// the git_* tools use. Status paths must be vault-relative, and the status must count the staged
// files outside the vault: an older companion that reports neither cannot say whether only the
// ledger is staged, so anchoring refuses to commit through it.
import { z } from "zod";
import { bridgeTimeouts, type M4Deps, openBridge } from "../tools/m4/shared";
import type { LedgerGit } from "./anchor";

const Paths = z.array(z.object({ path: z.string().optional() })).default([]);
const GitStatus = z.object({
  paths_relative_to_vault: z.literal(true),
  staged_outside_vault: z.number().int().nonnegative(),
  staged: Paths,
  changed: Paths,
});

const paths = (rows: z.infer<typeof Paths>) => rows.flatMap((row) => (row.path ? [row.path] : []));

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
    async status() {
      const result = await client.request<Record<string, unknown>>({
        method: "POST",
        path: "/git/status",
        plugin: "git",
        timeoutMs: timeouts().timeoutMs,
      });
      const status = GitStatus.safeParse(result);
      if (!status.success) {
        throw new Error(
          "the companion plugin's git status does not report what is staged outside the vault; update the companion plugin inside Obsidian",
        );
      }
      return {
        staged: paths(status.data.staged),
        changed: paths(status.data.changed),
        stagedOutside: status.data.staged_outside_vault,
      };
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
