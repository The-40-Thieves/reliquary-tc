/** Half-open, zero-based line ranges: `before` lines replaced by `after` lines. */
export interface LineChange {
  beforeStart: number;
  beforeEnd: number;
  afterStart: number;
  afterEnd: number;
}

export interface LineChanges {
  before: string[];
  after: string[];
  /** Undefined when the versions differ by more single-line edits than the bound. */
  changes: LineChange[] | undefined;
}

// Bounds the alignment at roughly (lines in both versions) x MAX_EDITS steps.
const MAX_EDITS = 500;

/** Lines with their own endings kept, so a changed ending is a changed line. */
export function splitReviewLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code !== 10 && code !== 13) continue;
    if (code === 13 && text.charCodeAt(i + 1) === 10) i++;
    lines.push(text.slice(start, i + 1));
    start = i + 1;
  }
  if (start < text.length) lines.push(text.slice(start));
  return lines;
}

type Trace = { rounds: Int32Array[]; mid: number };

/** Myers' shortest edit search; undefined past MAX_EDITS. */
function search(a: Int32Array, b: Int32Array): Trace | undefined {
  const max = Math.min(a.length + b.length, MAX_EDITS);
  const mid = max + 1;
  const reach = new Int32Array(2 * max + 3);
  const rounds: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    rounds.push(reach.slice());
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && (reach[mid + k - 1] ?? 0) < (reach[mid + k + 1] ?? 0));
      let x = down ? (reach[mid + k + 1] ?? 0) : (reach[mid + k - 1] ?? 0) + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++;
      reach[mid + k] = x;
      if (x >= a.length && x - k >= b.length) return { rounds, mid };
    }
  }
  return undefined;
}

/** Marks which lines of each side the edit path removes or adds. */
function mark(trace: Trace, a: number, b: number): [Uint8Array, Uint8Array] {
  const removed = new Uint8Array(a);
  const added = new Uint8Array(b);
  let x = a;
  let y = b;
  for (let d = trace.rounds.length - 1; d > 0; d--) {
    const reach = trace.rounds[d] as Int32Array;
    const at = (k: number) => reach[trace.mid + k] ?? 0;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    x = at(down ? k + 1 : k - 1);
    y = x - (down ? k + 1 : k - 1);
    if (down) added[y] = 1;
    else removed[x] = 1;
  }
  return [removed, added];
}

function group(removed: Uint8Array, added: Uint8Array, offset: number): LineChange[] {
  const changes: LineChange[] = [];
  let i = 0;
  let j = 0;
  while (i < removed.length || j < added.length) {
    if (!removed[i] && !added[j]) {
      i++;
      j++;
      continue;
    }
    const start = { beforeStart: i + offset, afterStart: j + offset };
    while (removed[i] || added[j]) {
      if (removed[i]) i++;
      else j++;
    }
    changes.push({ ...start, beforeEnd: i + offset, afterEnd: j + offset });
  }
  return changes;
}

/** A line alignment of two note versions: an aid to reading, never the reviewed content. */
export function lineChanges(beforeText: string, afterText: string): LineChanges {
  const before = splitReviewLines(beforeText);
  const after = splitReviewLines(afterText);
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  const room = Math.min(before.length, after.length) - head;
  while (tail < room && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const ids = new Map<string, number>();
  const idOf = (line: string) => ids.get(line) ?? ids.set(line, ids.size).size - 1;
  const a = Int32Array.from(before.slice(head, before.length - tail), idOf);
  const b = Int32Array.from(after.slice(head, after.length - tail), idOf);
  const trace = search(a, b);
  if (!trace) return { before, after, changes: undefined };
  const [removed, added] = mark(trace, a.length, b.length);
  return { before, after, changes: group(removed, added, head) };
}
