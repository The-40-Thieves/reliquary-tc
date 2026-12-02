// Directed-cycle enumeration for find_link_cycles and vault_health_score (Refs #1332).
import type { ScanSteps } from "../../util/scan-steps";
import { restrictGraph } from "../link-graph";

/** Work budget for cycle scans, including graph preparation, edge visits and reported paths. */
export const CYCLE_SCAN_WORK_CAP = 2_000_000;

/** find_link_cycles' default bounds, which lint_wiki's cycles check uses as well. */
export const LINT_CYCLE_MIN_LENGTH = 3;
export const LINT_CYCLE_MAX_LENGTH = 10;

export interface CycleScanOptions {
  /** Cycles kept in the returned page. */
  limit: number;
  /** Cycles with fewer links than this are not counted (2 is a note and the note it links back to). */
  minLength: number;
  /** Cycles with more links than this are not counted; they are tallied in `skippedLonger`. */
  maxLength: number;
  /** Work the scan may spend before it stops counting (see CYCLE_SCAN_WORK_CAP). */
  maxWork: number;
  /** Keep counting after the page is full (for `total`). False stops the scan at a full page. */
  countPastLimit: boolean;
}

export interface CycleScan {
  /** The first `limit` cycles found, each an ordered path whose last node repeats the first. */
  cycles: string[][];
  /** Cycles counted within [minLength, maxLength]. A lower bound when `truncated`. */
  total: number;
  skippedShorter: number;
  skippedLonger: number;
  /** True when the work cap stopped the scan before every cycle was counted. */
  truncated: boolean;
}

interface CycleEnumeration extends CycleScan {
  skippedLongerTruncated: boolean;
}

function emptyCycleScan(): CycleScan {
  return {
    cycles: [],
    total: 0,
    skippedShorter: 0,
    skippedLonger: 0,
    truncated: false,
  };
}

function countBackEdge(
  stack: string[],
  target: string,
  opts: CycleScanOptions,
  result: CycleScan,
): number {
  const index = stack.lastIndexOf(target);
  if (index < 0) return 0;
  const links = stack.length - index;
  if (links > opts.maxLength) result.skippedLonger++;
  else if (links < opts.minLength) result.skippedShorter++;
  else {
    result.total++;
    if (result.cycles.length < opts.limit) result.cycles.push([...stack.slice(index), target]);
  }
  return links;
}

/** Cheap back-edge sample for health scoring and scheduled lint, not a complete enumeration. */
export function* findBackEdgeCyclesSteps(
  out: Map<string, Set<string>>,
  opts: CycleScanOptions,
): ScanSteps<CycleScan> {
  const { limit, maxWork, countPastLimit } = opts;
  const state = new Map<string, number>(); // 0 unseen, 1 on-stack, 2 done
  const stack: string[] = [];
  const nexts: Iterator<string>[] = [];
  const result = emptyCycleScan();
  let work = 0;
  const enter = (u: string): void => {
    state.set(u, 1);
    stack.push(u);
    nexts.push((out.get(u) ?? new Set<string>()).values());
    work++;
  };
  outer: for (const n of out.keys()) {
    if ((state.get(n) ?? 0) !== 0) continue;
    if (work >= maxWork) {
      result.truncated = true;
      break;
    }
    enter(n);
    yield;
    while (stack.length > 0) {
      if (work >= maxWork) {
        result.truncated = true;
        break outer;
      }
      const nx = (nexts[nexts.length - 1] as Iterator<string>).next();
      work++;
      if (nx.done) {
        nexts.pop();
        state.set(stack.pop() as string, 2);
        yield;
        continue;
      }
      const w = nx.value;
      const s = state.get(w) ?? 0;
      if (s === 1) {
        const before = result.total;
        work += countBackEdge(stack, w, opts, result);
        if (result.total > before && !countPastLimit && result.cycles.length >= limit) break outer;
      } else if (s === 0) {
        enter(w);
        yield;
      }
    }
    yield;
  }
  return result;
}

type ChargeWork = (units?: number) => boolean;
type CycleGraph = {
  nodes: string[];
  forward: Map<string, Set<string>>;
  reverse: Map<string, Set<string>>;
  dead: string[];
};

// Code-unit ordering is independent of the machine's locale and preserves canonical rotations.
const comparePaths = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function* prepareCycleGraph(
  out: Map<string, Set<string>>,
  charge: ChargeWork,
): ScanSteps<CycleGraph | undefined> {
  const sortCost = (size: number): number => size * Math.max(1, Math.ceil(Math.log2(size || 1)));
  if (!charge(sortCost(out.size))) return undefined;
  const nodes = [...out.keys()].sort(comparePaths);
  const forward = new Map<string, Set<string>>();
  const reverse = new Map<string, Set<string>>();
  for (const node of nodes) {
    reverse.set(node, new Set());
    yield;
  }
  for (const node of nodes) {
    const neighbors = out.get(node) as Set<string>;
    if (!charge(sortCost(neighbors.size) + 1)) return undefined;
    const edges = new Set<string>();
    for (const target of [...neighbors].sort(comparePaths)) {
      if (!charge()) return undefined;
      const incoming = reverse.get(target);
      if (incoming) {
        edges.add(target);
        incoming.add(node);
      }
      yield;
    }
    forward.set(node, edges);
    yield;
  }
  const dead: string[] = [];
  for (const node of nodes) {
    if (!charge()) return undefined;
    if (!forward.get(node)?.size || !reverse.get(node)?.size) dead.push(node);
    yield;
  }
  return { nodes, forward, reverse, dead };
}

// Each removed edge is visited at most twice. Queue only vertices whose degree has reached zero.
function* peel(
  { forward, reverse }: CycleGraph,
  queue: string[],
  charge: ChargeWork,
): ScanSteps<boolean> {
  while (queue.length) {
    if (!charge()) return false;
    const node = queue.pop() as string;
    const outgoing = forward.get(node);
    const incoming = reverse.get(node);
    if (!outgoing || !incoming) {
      yield;
      continue;
    }
    forward.delete(node);
    reverse.delete(node);
    for (const target of outgoing) {
      if (!charge()) return false;
      const edges = reverse.get(target);
      if (edges?.delete(node) && !edges.size) queue.push(target);
      yield;
    }
    for (const source of incoming) {
      if (!charge()) return false;
      const edges = forward.get(source);
      if (edges?.delete(node) && !edges.size) queue.push(source);
      yield;
    }
    yield;
  }
  return true;
}

// Shortest return distances in the remaining graph. A path that cannot return within its
// remaining length cannot close a matching cycle, even if it lies in a dense component.
function* returnDistances(
  reverse: CycleGraph["reverse"],
  start: string,
  maxDepth: number,
  charge: ChargeWork,
): ScanSteps<Map<string, number> | undefined> {
  const distances = new Map([[start, 0]]);
  const queue = [start];
  for (let i = 0; i < queue.length; i++) {
    if (!charge()) return undefined;
    const node = queue[i] as string;
    const distance = (distances.get(node) as number) + 1;
    if (distance < maxDepth) {
      for (const source of reverse.get(node) ?? []) {
        if (!charge()) return undefined;
        if (!distances.has(source)) {
          distances.set(source, distance);
          queue.push(source);
        }
        yield;
      }
    }
    yield;
  }
  return distances;
}

/** A pass stops at the requested depth, reporting whether deeper paths remain unexplored. */
function* enumeratePass(
  out: Map<string, Set<string>>,
  maxDepth: number,
  charge: ChargeWork,
  onCycle: (path: string[], start: string) => boolean,
): ScanSteps<{ complete: boolean; depthLimited: boolean }> {
  const status = { complete: false, depthLimited: false };
  const graph = yield* prepareCycleGraph(out, charge);
  if (!graph || !(yield* peel(graph, graph.dead, charge))) return status;
  const { nodes, forward, reverse } = graph;
  for (const start of nodes) {
    if (!charge()) return status;
    yield;
    const edges = forward.get(start);
    if (!edges) continue;
    const distances = yield* returnDistances(reverse, start, maxDepth, charge);
    if (!distances) return status;
    const path = [start];
    const active = new Set(path);
    const frames = [edges.values()];
    while (frames.length) {
      if (!charge()) return status;
      const next = (frames[frames.length - 1] as Iterator<string>).next();
      if (next.done) {
        frames.pop();
        active.delete(path.pop() as string);
      } else if (next.value === start) {
        if (!charge(path.length) || !onCycle(path, start)) return status;
      } else if (!active.has(next.value)) {
        const distance = distances.get(next.value);
        if (distance === undefined || path.length + distance > maxDepth) {
          status.depthLimited = true;
        } else {
          active.add(next.value);
          path.push(next.value);
          frames.push((forward.get(next.value) as Set<string>).values());
        }
      }
      yield;
    }
    if (!(yield* peel(graph, [start], charge))) return status;
  }
  status.complete = true;
  return status;
}

/** Enumerate each simple directed cycle starting from its smallest path. Remove that node
 * afterwards and peel vertices without incoming or outgoing edges; neither can occur in another
 * cycle. Count matching and shorter loops first, then count longer ones using the remaining work
 * budget. The two passes have separate completeness flags. */
export function* findLinkCyclesSteps(
  out: Map<string, Set<string>>,
  opts: CycleScanOptions,
): ScanSteps<CycleEnumeration> {
  const result: CycleEnumeration = {
    ...emptyCycleScan(),
    truncated: true,
    skippedLongerTruncated: true,
  };
  let remaining = opts.maxWork;
  const charge: ChargeWork = (units = 1) => {
    remaining -= units;
    return remaining >= 0;
  };
  const first = yield* enumeratePass(out, opts.maxLength, charge, (path, start) => {
    if (path.length < opts.minLength) result.skippedShorter++;
    else {
      result.total++;
      if (result.cycles.length < opts.limit) result.cycles.push([...path, start]);
    }
    return opts.countPastLimit || result.cycles.length < opts.limit;
  });
  if (!first.complete) return result;
  result.truncated = false;
  if (first.depthLimited) {
    const longer = yield* enumeratePass(out, Infinity, charge, (path) => {
      if (path.length > opts.maxLength) result.skippedLonger++;
      return true;
    });
    if (!longer.complete) return result;
  }
  result.skippedLongerTruncated = false;
  return result;
}

/** The graph restricted to notes under `folder`: members outside it, and edges leaving it, are gone. */
export function restrictToFolder(
  out: Map<string, Set<string>>,
  folder: string,
): Map<string, Set<string>> {
  const prefix = `${folder}/`;
  const inside = new Set<string>();
  for (const [p, targets] of out) {
    for (const n of [p, ...targets]) if (n.startsWith(prefix)) inside.add(n);
  }
  return restrictGraph(out, inside);
}
