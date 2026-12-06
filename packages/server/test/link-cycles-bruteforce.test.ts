// Cross-check of the cycle enumeration against brute force on small random directed graphs
// (Refs #1332). The graphs come from a seeded generator, so a failure names a seed that replays.
import { describe, expect, it } from "vitest";
import { CYCLE_SCAN_WORK_CAP, findLinkCyclesSteps } from "../src/tools/m1/link-cycles";
import { drainSteps } from "../src/util/scan-steps";

type Graph = Map<string, Set<string>>;

/** mulberry32: a small deterministic generator, uniform in [0, 1). */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomGraph(rand: () => number): Graph {
  const size = 2 + Math.floor(rand() * 5); // 2 to 6 notes
  const density = 0.15 + rand() * 0.7;
  const nodes = Array.from({ length: size }, (_, i) => `n${i}`);
  const graph: Graph = new Map(nodes.map((n) => [n, new Set<string>()]));
  for (const a of nodes) {
    for (const b of nodes) if (a !== b && rand() < density) graph.get(a)?.add(b);
  }
  return graph;
}

/** Every ordering of `rest`, each prefixed with `head`. */
function orderings(head: string[], rest: string[]): string[][] {
  if (rest.length === 0) return [head];
  return rest.flatMap((n, i) =>
    orderings([...head, n], [...rest.slice(0, i), ...rest.slice(i + 1)]),
  );
}

/** Every simple cycle, tried as each ordering of each subset that starts at its smallest note. */
function bruteForceCycles(graph: Graph): string[] {
  const nodes = [...graph.keys()].sort();
  const found: string[] = [];
  for (let mask = 1; mask < 2 ** nodes.length; mask++) {
    const subset = nodes.filter((_, i) => mask & (1 << i));
    if (subset.length < 2) continue;
    for (const ring of orderings([subset[0] as string], subset.slice(1))) {
      const closes = ring.every((n, i) => graph.get(n)?.has(ring[(i + 1) % ring.length] as string));
      if (closes) found.push(ring.join(" > "));
    }
  }
  return found.sort();
}

const scan = (graph: Graph, minLength: number, maxLength: number) =>
  drainSteps(
    findLinkCyclesSteps(graph, {
      limit: 1000,
      minLength,
      maxLength,
      maxWork: CYCLE_SCAN_WORK_CAP,
      countPastLimit: true,
    }),
  );

const lengthOf = (ring: string): number => ring.split(" > ").length;

describe("find_link_cycles: brute-force cross-check", () => {
  it("lists every simple cycle of a random graph exactly once", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const graph = randomGraph(seeded(seed));
      const expected = bruteForceCycles(graph);
      const got = scan(graph, 2, 1000);
      const listed = got.cycles.map((c) => c.slice(0, -1).join(" > "));
      expect(got.truncated, `seed ${seed}`).toBe(false);
      expect(new Set(listed).size, `seed ${seed}: a cycle listed twice`).toBe(listed.length);
      expect([...listed].sort(), `seed ${seed}`).toEqual(expected);
      expect(got.total, `seed ${seed}`).toBe(expected.length);
    }
  });

  it("counts the cycles inside and outside random length bounds", () => {
    for (let seed = 401; seed <= 800; seed++) {
      const rand = seeded(seed);
      const graph = randomGraph(rand);
      const min = 2 + Math.floor(rand() * 3);
      const max = min + Math.floor(rand() * 3);
      const expected = bruteForceCycles(graph);
      const got = scan(graph, min, max);
      const inside = expected.filter((r) => lengthOf(r) >= min && lengthOf(r) <= max);
      expect([got.truncated, got.skippedLongerTruncated], `seed ${seed}`).toEqual([false, false]);
      expect(got.cycles.map((c) => c.slice(0, -1).join(" > ")).sort(), `seed ${seed}`).toEqual(
        inside,
      );
      expect(
        { total: got.total, shorter: got.skippedShorter, longer: got.skippedLonger },
        `seed ${seed}`,
      ).toEqual({
        total: inside.length,
        shorter: expected.filter((r) => lengthOf(r) < min).length,
        longer: expected.filter((r) => lengthOf(r) > max).length,
      });
    }
  });
});
