// Linear-time scanner for `[[wikilinks]]`/`![[embeds]]` and `[md](links)`/`![md](embeds)`,
// replacing the regex parse both links.ts (extractLinks) and rewrite.ts (rewriteLinks) used to
// duplicate: `/(!?)\[\[([^\]\n]+?)\]\]/g` and `/(!?)\[([^\]\n]*)\]\(([^)\n]+)\)/g`.
//
// Both regexes are O(n^2) on adversarial input (measured: an 80 KB line of repeated "[a](" with
// no closing ")" took 11+ seconds). The character classes forbid the delimiter they are looking
// for (`[^\]\n]` can never consume a `]`), so a single match attempt never backtracks internally —
// but every FAILED start position (every "[" with no eventual closer on the line) re-scans forward
// to the end of the line before giving up, and a crafted line can have O(n) such starts. `recheck`
// (github.com/makenowjust-labs/recheck) confirms both as "vulnerable, polynomial degree 2"; see
// scripts/check-redos.mjs, which re-runs that check on every regex here and in experiential/ as a
// recurrence guard.
//
// The fix: precompute, once per line, the index of the next `]` (and `)`) at or after every
// position — an O(n) backward pass — so each candidate start position resolves its closing
// delimiter in O(1) instead of rescanning. The scan loop below then walks the line exactly once,
// mirroring `String.matchAll`'s per-position retry-on-failure / skip-past-match-on-success
// semantics, so output is byte-identical to the regex it replaces (see
// test/link-scan-equivalence.test.ts) at O(n) total cost (see test/link-scan-perf.test.ts).
//
// One deliberate difference from those regexes (GH #1657): a wikilink may hold paired brackets,
// `[[Note|a [b] c]]`, which `[^\]\n]` could never match, so the link was dropped and its target
// read as an orphan. See `wikiCloser`. Every match the regex made is still made, unchanged.

// Test-only work probe. A scaling test cannot see the plain `line[i]` reads and the Int32Array
// pass these scanners make (no String.prototype call to count), so each scan reports the steps it
// took to `workProbe` when one is installed: test/link-scan-perf.test.ts asserts how that count
// GROWS with the input, which a clock cannot do without flaking on a loaded runner. Production
// installs none: the cost is a local integer increment per step and one null check per call.
let workProbe: ((steps: number) => void) | null = null;

/** Install (or, with `null`, remove) the work probe described above. Tests only. */
export function setLinkScanWorkProbe(probe: ((steps: number) => void) | null): void {
  workProbe = probe;
}

/** next[i] = index of the first occurrence of `ch` in `line` at position >= i, or -1. */
function nextOccurrence(line: string, ch: string): Int32Array {
  const n = line.length;
  const next = new Int32Array(n + 1);
  next[n] = -1;
  let last = -1;
  for (let i = n - 1; i >= 0; i--) {
    if (line[i] === ch) last = i;
    next[i] = last;
  }
  workProbe?.(n + 1);
  return next;
}

export interface WikiScanMatch {
  /** Index of the match's first character (the `!` when `bang`, else the first `[`). */
  start: number;
  /** Index just past the closing `]]`. */
  end: number;
  raw: string;
  bang: boolean;
  /** Raw text between `[[` and `]]`, unsplit (callers separate heading/alias/target). */
  inner: string;
}

export interface MdScanMatch {
  start: number;
  end: number;
  raw: string;
  bang: boolean;
  display: string;
  url: string;
}

/** close[i] = index of the first `]]` at position >= i; stop[i] = index of the first `[[`, `](` or
 *  newline at position >= i. -1 when there is none. One backward pass. */
function loneBracketTables(line: string): { close: number[]; stop: number[] } {
  const n = line.length;
  // Built back to front (entry n first), then reversed into position.
  const close = [-1];
  const stop = [-1];
  let lastClose = -1;
  let lastStop = -1;
  for (let i = n - 1; i >= 0; i--) {
    const ch = line.charAt(i);
    const after = line.charAt(i + 1);
    if (ch === "]" && after === "]") lastClose = i;
    if (ch === "\n" || (ch === "[" && after === "[") || (ch === "]" && after === "(")) lastStop = i;
    close.push(lastClose);
    stop.push(lastStop);
  }
  workProbe?.(n + 1);
  return { close: close.reverse(), stop: stop.reverse() };
}

/** For wikilink content starting at `contentStart`, the index of its closing `]]`, or -1 when it is
 *  not a link. Content is at least one character and does not start with `]`.
 *
 *  When the first `]` is itself followed by `]`, this is the old regex's match, unchanged. When it
 *  is a lone `]` (GH #1657), the link ends at the first `]]` after it, on two conditions:
 *  - no `[[`, `](` or newline comes first: a second opener means this one was never closed, and
 *    `](` is a markdown link, which keeps its own match;
 *  - the brackets in between pair up (`a [b] c`): each `]` closes an earlier `[` and none stays
 *    open. Prose such as `arr[[0] + x[1]]` fails this, so prune never rewrites it as a link.
 *  Obsidian's help documents only that `[[` and `]]` "may not work" inside a link and is silent on
 *  a lone bracket, so this is the narrowest reading that keeps the reported links.
 *
 *  Cost: the tables are built on the first lone `]` only. The pairing check walks the inner text,
 *  which holds no `[[`, so only the starts at `!`, `[[` and `[[[` of one opener can walk the same
 *  text: at most three walks per character of the line. */
function wikiCloser(line: string, nextBracket: Int32Array): (contentStart: number) => number {
  let tables: ReturnType<typeof loneBracketTables> | null = null;
  return (contentStart) => {
    const first = nextBracket.at(contentStart) ?? -1;
    if (first === -1 || first === contentStart) return -1;
    if (line[first + 1] === "]") return first;
    tables ??= loneBracketTables(line);
    const close = tables.close.at(first + 1) ?? -1;
    const stop = tables.stop.at(contentStart) ?? -1;
    if (close === -1 || (stop !== -1 && stop < close)) return -1;
    return bracketsPair(line, contentStart, close) ? close : -1;
  };
}

/** Whether the square brackets in `line[from, to)` pair up: every `]` closes an earlier `[` of the
 *  range and no `[` is left open. Stops at the first `]` that closes nothing. */
function bracketsPair(line: string, from: number, to: number): boolean {
  let depth = 0;
  let i = from;
  for (; i < to && depth >= 0; i++) {
    const ch = line[i];
    if (ch === "[") depth++;
    else if (ch === "]") depth--;
  }
  workProbe?.(i - from);
  return depth === 0;
}

/** `[[wikilinks]]` and `![[embeds]]` on one line, in O(line.length): the matches of
 *  `/(!?)\[\[([^\]\n]+?)\]\]/g`, plus links holding paired brackets (see `wikiCloser`). */
export function scanWikilinks(line: string): WikiScanMatch[] {
  const out: WikiScanMatch[] = [];
  const n = line.length;
  if (n === 0) return out;
  const closeOf = wikiCloser(line, nextOccurrence(line, "]"));
  let i = 0;
  let steps = 0;
  while (i < n) {
    steps++;
    const bang = line[i] === "!";
    const open = bang ? i + 1 : i;
    if (line[open] !== "[" || line[open + 1] !== "[") {
      i++;
      continue;
    }
    const contentStart = open + 2;
    const close1 = closeOf(contentStart);
    if (close1 === -1) {
      i++;
      continue;
    }
    const end = close1 + 2;
    out.push({
      start: i,
      end,
      raw: line.slice(i, end),
      bang,
      inner: line.slice(contentStart, close1),
    });
    i = end;
  }
  workProbe?.(steps);
  return out;
}

/** Equivalent to `[...line.matchAll(/(!?)\[([^\]\n]*)\]\(([^)\n]+)\)/g)]`, in O(line.length). */
export function scanMdLinks(line: string): MdScanMatch[] {
  const out: MdScanMatch[] = [];
  const n = line.length;
  if (n === 0) return out;
  const nextBracket = nextOccurrence(line, "]");
  const nextParen = nextOccurrence(line, ")");
  let i = 0;
  let steps = 0;
  while (i < n) {
    steps++;
    const bang = line[i] === "!";
    const open = bang ? i + 1 : i;
    if (line[open] !== "[") {
      i++;
      continue;
    }
    const dispStart = open + 1;
    // `[^\]\n]*` allows zero chars, so close === dispStart (empty display "[]") is valid.
    const close = (dispStart <= n ? nextBracket[dispStart] : -1) ?? -1;
    if (close === -1 || line[close + 1] !== "(") {
      i++;
      continue;
    }
    const urlStart = close + 2;
    // `[^)\n]+` requires >= 1 char, so closeParen === urlStart (empty "()") is invalid.
    const closeParen = (urlStart <= n ? nextParen[urlStart] : -1) ?? -1;
    if (closeParen === -1 || closeParen === urlStart) {
      i++;
      continue;
    }
    const end = closeParen + 1;
    out.push({
      start: i,
      end,
      raw: line.slice(i, end),
      bang,
      display: line.slice(dispStart, close),
      url: line.slice(urlStart, closeParen),
    });
    i = end;
  }
  workProbe?.(steps);
  return out;
}

/** Rebuild a line with each match's span replaced by `replacement(match)`, preserving everything
 *  between matches verbatim — the scan-based equivalent of `line.replace(globalRegex, cb)`. */
export function applyScanReplacements<M extends { start: number; end: number }>(
  line: string,
  matches: M[],
  replacement: (m: M) => string,
): string {
  if (matches.length === 0) return line;
  let result = "";
  let last = 0;
  for (const m of matches) {
    result += line.slice(last, m.start);
    result += replacement(m);
    last = m.end;
  }
  result += line.slice(last);
  return result;
}

export type LinkScanMatch =
  | ({ kind: "wikilink" } & WikiScanMatch)
  | ({ kind: "mdlink" } & MdScanMatch);

/** The matches of `/(!?)\[\[([^\]\n]+?)\]\]|(!?)\[([^\]\n]*)\]\(([^)\n]+)\)/g` (prune.ts's single
 *  alternation `LINK` regex, another duplicate of the same O(n^2) shape), plus wikilinks holding
 *  paired brackets (see `wikiCloser`), in O(line.length). At any start position the wikilink and mdlink
 *  local checks are mutually exclusive: the mdlink needs the first `]` of the bracketed content to
 *  be followed by `(`, and a wikilink whose first `]` is followed by `(` is refused by
 *  `wikiCloser`. So trying wikilink first reproduces the alternation's left-to-right,
 *  first-alternative-wins semantics exactly. */
export function scanLinks(line: string): LinkScanMatch[] {
  const out: LinkScanMatch[] = [];
  const n = line.length;
  if (n === 0) return out;
  const nextBracket = nextOccurrence(line, "]");
  const nextParen = nextOccurrence(line, ")");
  const closeOf = wikiCloser(line, nextBracket);
  let i = 0;
  let steps = 0;
  while (i < n) {
    steps++;
    const bang = line[i] === "!";
    const open = bang ? i + 1 : i;
    if (line[open] === "[" && line[open + 1] === "[") {
      const contentStart = open + 2;
      const close1 = closeOf(contentStart);
      if (close1 !== -1) {
        const end = close1 + 2;
        out.push({
          kind: "wikilink",
          start: i,
          end,
          raw: line.slice(i, end),
          bang,
          inner: line.slice(contentStart, close1),
        });
        i = end;
        continue;
      }
    }
    if (line[open] === "[") {
      const dispStart = open + 1;
      const close = (dispStart <= n ? nextBracket[dispStart] : -1) ?? -1;
      if (close !== -1 && line[close + 1] === "(") {
        const urlStart = close + 2;
        const closeParen = (urlStart <= n ? nextParen[urlStart] : -1) ?? -1;
        if (closeParen !== -1 && closeParen !== urlStart) {
          const end = closeParen + 1;
          out.push({
            kind: "mdlink",
            start: i,
            end,
            raw: line.slice(i, end),
            bang,
            display: line.slice(dispStart, close),
            url: line.slice(urlStart, closeParen),
          });
          i = end;
          continue;
        }
      }
    }
    i++;
  }
  workProbe?.(steps);
  return out;
}

/** Inline `` `code` `` runs on one line, as a FLAT list of half-open spans: `[start0, end0, start1,
 *  end1, ...]`, in increasing order and pairwise disjoint (each run resumes after the previous
 *  one). A flat number list, not `[start, end]` tuples from `matchAll`: a line of "`x" repeated
 *  holds one span per 4 bytes, and a match array plus a tuple per span put enough live objects on
 *  the heap to push 2 MB inputs into GC promotion (scan time 2.5x per doubling on macOS CI,
 *  slope 1.64 over the 1.6 cap); the flat list allocates no per-span object. */
export function inlineCodeRanges(line: string): number[] {
  const spans: number[] = [];
  let steps = 0;
  let open = line.indexOf("`");
  while (open >= 0) {
    steps++;
    const close = line.indexOf("`", open + 1);
    if (close < 0) break; // an unclosed run has no closing backtick, so no later run can match either
    spans.push(open, close + 1);
    open = line.indexOf("`", close + 1);
  }
  workProbe?.(steps);
  return spans;
}

/** Whether `idx` falls inside one of `ranges` (sorted and disjoint, as `inlineCodeRanges`
 *  returns them). Binary search: a per-link/per-tag `ranges.some` was O(spans x matches) — a line
 *  of "`a`[b](c) " repeated measured 23 s at 640 KB — where this is O(log spans). */
export function inCodeRange(ranges: ReadonlyArray<number>, idx: number): boolean {
  let lo = 0;
  let hi = (ranges.length >> 1) - 1;
  let steps = 0;
  while (lo <= hi) {
    steps++;
    const mid = (lo + hi) >>> 1;
    if (idx < (ranges[mid * 2] as number)) hi = mid - 1;
    else if (idx >= (ranges[mid * 2 + 1] as number)) lo = mid + 1;
    else {
      workProbe?.(steps);
      return true;
    }
  }
  workProbe?.(steps);
  return false;
}
