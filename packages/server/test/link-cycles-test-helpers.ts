// Shared by the find_link_cycles option tests: one call over a throwaway vault, and its loops as
// sorted strings.
import { makeTestVault, type TestVault, type TestVaultOptions } from "./m1-helpers";

/** One link of a loop as `include_context` reports it. */
export type CycleLink = {
  from: string;
  to: string;
  line?: number;
  text?: string;
  truncated?: boolean;
  property?: string;
  more?: number;
  missing?: boolean;
};

export type CycleResult = {
  total: number;
  cycles: string[][];
  skipped_shorter: number;
  ignored_index_links?: number;
  link_context?: CycleLink[][];
  context_truncated?: boolean;
  notes_read_refused?: number;
};

/** Run find_link_cycles (limit 100) over `files`; the caller cleans the returned vault up. */
export async function scanCycles(
  files: Record<string, string>,
  input: Record<string, unknown> = {},
  opts: { acl?: TestVaultOptions["acl"]; grantedScopes?: Set<string> } = {},
): Promise<{ v: TestVault; d: CycleResult }> {
  const v = makeTestVault({ files, ...(opts.acl ? { acl: opts.acl } : {}) });
  const r = await v.call(
    "find_link_cycles",
    { vault: "test", limit: 100, ...input },
    opts.grantedScopes ? { grantedScopes: opts.grantedScopes } : undefined,
  );
  if (!r.ok) {
    v.cleanup();
    throw new Error(JSON.stringify(r));
  }
  return { v, d: r.data as CycleResult };
}

export const rings = (d: CycleResult): string[] =>
  d.cycles.map((c) => c.slice(0, -1).join(" > ")).sort();

/** The context of the link leaving `from`, in whichever returned loop has one. */
export const contextOf = (d: CycleResult, from: string): CycleLink | undefined =>
  (d.link_context ?? []).flat().find((l) => l.from === from);
