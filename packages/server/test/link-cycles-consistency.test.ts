// lint_wiki's cycles check and vault_health_score count the loops find_link_cycles lists, under the
// same default bounds (Refs #1332).
import { afterEach, describe, expect, it } from "vitest";
import { makeWikiHarness, type WikiHarness } from "./wiki-test-helpers";

type Proposal = { kind: string; subject: string; related?: string[] };

const note = (...links: string[]): string =>
  `---\nsources: [x]\n---\n${links.map((l) => `[[${l}]]`).join(" ")}\n`;

// Three notes that all link each other: two three-note loops (A B C and A C B) and three pairs.
// A single depth-first pass sees only one of the two loops.
const DENSE: Record<string, string> = {
  "loops/Tri A.md": note("Tri B", "Tri C"),
  "loops/Tri B.md": note("Tri A", "Tri C"),
  "loops/Tri C.md": note("Tri A", "Tri B"),
};

let h: WikiHarness;
afterEach(() => h?.v.cleanup());
const harness = (files: Record<string, string>): WikiHarness => {
  h = makeWikiHarness({ files, acl: { readPaths: ["**"] } });
  return h;
};

/** A loop as its member list rotated to start at the smallest path. */
function ring(members: string[]): string {
  const at = members.indexOf([...members].sort()[0] as string);
  return [...members.slice(at), ...members.slice(0, at)].join(" > ");
}

async function toolLoops(hh: WikiHarness): Promise<string[]> {
  const d = await hh.data("find_link_cycles", { limit: 100 });
  return (d.cycles as string[][]).map((c) => ring(c.slice(0, -1))).sort();
}

async function lintLoops(hh: WikiHarness, input: Record<string, unknown> = {}) {
  const d = await hh.data("lint_wiki", { checks: ["cycles"], ...input });
  const found = (d.proposals as Proposal[]).filter((p) => p.kind === "link_cycle");
  return { d, loops: found.map((p) => ring([p.subject, ...(p.related ?? [])])).sort() };
}

describe("link cycles: lint_wiki and vault_health_score agree with find_link_cycles", () => {
  it("lint_wiki proposes every loop find_link_cycles lists", async () => {
    const hh = harness(DENSE);
    const listed = await toolLoops(hh);
    expect(listed).toHaveLength(2);
    expect((await lintLoops(hh)).loops).toEqual(listed);
  });

  it("a full lint page is reported as truncated, not as a work-cap stop", async () => {
    const { d, loops } = await lintLoops(harness(DENSE), { limit_per_check: 1 });
    expect(loops).toHaveLength(1);
    expect(d.truncated).toEqual(["link_cycle"]);
    expect(JSON.stringify(d.notes ?? [])).not.toContain("work cap");
  });

  it("vault_health_score counts the loops find_link_cycles lists", async () => {
    const hh = harness({
      ...DENSE,
      "loops/Pair One.md": note("Pair Two"),
      "loops/Pair Two.md": note("Pair One"),
    });
    const listed = await toolLoops(hh);
    const d = await hh.data("vault_health_score", {});
    expect(d.metrics.cycles).toBe(listed.length);
    expect(d.breakdown.cycle_penalty).toBe(listed.length * 2);
  });
});
