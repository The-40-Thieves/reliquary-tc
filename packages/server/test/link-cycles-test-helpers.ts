// Shared by the find_link_cycles option tests: one call over a throwaway vault, and its loops as
// sorted strings.
import { makeTestVault, type TestVault } from "./m1-helpers";

export type CycleResult = {
  total: number;
  cycles: string[][];
  skipped_shorter: number;
  ignored_index_links?: number;
};

/** Run find_link_cycles (limit 100) over `files`; the caller cleans the returned vault up. */
export async function scanCycles(
  files: Record<string, string>,
  input: Record<string, unknown> = {},
): Promise<{ v: TestVault; d: CycleResult }> {
  const v = makeTestVault({ files });
  const r = await v.call("find_link_cycles", { vault: "test", limit: 100, ...input });
  if (!r.ok) {
    v.cleanup();
    throw new Error(JSON.stringify(r));
  }
  return { v, d: r.data as CycleResult };
}

export const rings = (d: CycleResult): string[] =>
  d.cycles.map((c) => c.slice(0, -1).join(" > ")).sort();
