// A file-name pattern from a SCHEMA.md layer: a subset of regular-expression syntax, matched by this
// module in time linear in the name. No RegExp is ever built from vault text, and nothing backtracks.
// Read: literals, `.`, `\d \w \s` (and their negations), an escaped punctuation character, classes
// `[a-z0-9_]` and `[^...]`, and one quantifier (`? * + {n} {n,} {n,m}`) per item. `^` first and `$`
// last are accepted and change nothing: the whole name must match. Groups, alternation,
// back-references, look-around and lazy quantifiers are refused, so a layer reports them.

type Test = (cp: number) => boolean;
interface Item {
  test: Test;
  min: number;
  max: number;
}
export type FilenamePattern = readonly Item[];

const MAX_ITEMS = 256;
const MAX_COUNT = 1000;
/** A name longer than this matches nothing: no file system stores one. */
const MAX_NAME = 1024;

const cp = (c: string): number => c.codePointAt(0) as number;
const inRange = (lo: string, hi: string): Test => {
  const a = cp(lo);
  const b = cp(hi);
  return (c) => c >= a && c <= b;
};
const digit = inRange("0", "9");
const word: Test = (c) => digit(c) || inRange("a", "z")(c) || inRange("A", "Z")(c) || c === cp("_");
const space: Test = (c) => c === 32 || (c >= 9 && c <= 13) || c === 0xa0;
const not =
  (t: Test): Test =>
  (c) =>
    !t(c);
const SHORTHAND: Record<string, Test> = {
  d: digit,
  w: word,
  s: space,
  D: not(digit),
  W: not(word),
  S: not(space),
};

class Refused extends Error {}
const refuse = (why: string): never => {
  throw new Refused(why);
};

/** The test for the escape whose letter is `c`: a shorthand class, or the punctuation itself. */
function escapeTest(c: string | undefined): Test {
  if (c === undefined) return refuse("it ends with a lone backslash");
  const short = Object.hasOwn(SHORTHAND, c) ? SHORTHAND[c] : undefined;
  if (short) return short;
  if (word(cp(c))) return refuse(`the escape \\${c} is not supported`);
  const lit = cp(c);
  return (x) => x === lit;
}

/** A class starting after its `[` at `i`. Returns the test and the index after the closing `]`. */
function classTest(src: string[], start: number): { test: Test; next: number } {
  let i = start;
  const negated = src[i] === "^";
  if (negated) i++;
  const tests: Test[] = [];
  for (let first = true; ; first = false) {
    const c = src[i];
    if (c === undefined) return refuse("a [ class is not closed");
    if (c === "]" && !first) break;
    if (c === "\\") {
      tests.push(escapeTest(src[i + 1]));
      i += 2;
    } else if (src[i + 1] === "-" && src[i + 2] !== undefined && src[i + 2] !== "]") {
      const hi = src[i + 2] as string;
      if (hi === "\\" || cp(hi) < cp(c)) return refuse("a [ class has a range it cannot read");
      tests.push(inRange(c, hi));
      i += 3;
    } else {
      const lit = cp(c);
      tests.push((x) => x === lit);
      i++;
    }
  }
  const any: Test = (x) => tests.some((t) => t(x));
  return { test: negated ? not(any) : any, next: i + 1 };
}

/** The quantifier at `i`, if one is there: its bounds and the index after it. */
function quantifier(src: string[], i: number): { min: number; max: number; next: number } {
  const c = src[i];
  let q = { min: 1, max: 1, next: i };
  if (c === "?") q = { min: 0, max: 1, next: i + 1 };
  else if (c === "*") q = { min: 0, max: Infinity, next: i + 1 };
  else if (c === "+") q = { min: 1, max: Infinity, next: i + 1 };
  else if (c === "{") {
    const close = src.indexOf("}", i);
    const m = /^(\d{1,4})(,(\d{0,4}))?$/.exec(close < 0 ? "" : src.slice(i + 1, close).join(""));
    if (!m) return refuse("a { count is not {n}, {n,} or {n,m}");
    const min = Number(m[1]);
    const max = m[2] === undefined ? min : m[3] === "" ? Infinity : Number(m[3]);
    if (max < min || min > MAX_COUNT || (max !== Infinity && max > MAX_COUNT))
      return refuse(`a { count is out of order or over ${MAX_COUNT}`);
    q = { min, max, next: close + 1 };
  }
  const after = src[q.next];
  if (q.next !== i && (after === "?" || after === "+" || after === "*" || after === "{"))
    return refuse(
      "a quantifier follows a quantifier (lazy and possessive forms are not supported)",
    );
  return q;
}

/** The single-character test at `i` and the index after it. */
function atom(src: string[], i: number): { test: Test; next: number } {
  const c = src[i] as string;
  if (c === "(" || c === ")" || c === "|")
    return refuse("groups and alternation are not supported; list several patterns instead");
  if (c === "^" || c === "$")
    return refuse(`${c} is only read at the ${c === "^" ? "start" : "end"}`);
  if (c === "*" || c === "+" || c === "?" || c === "{") return refuse(`${c} has nothing to repeat`);
  if (c === "\\") return { test: escapeTest(src[i + 1]), next: i + 2 };
  if (c === "[") return classTest(src, i + 1);
  if (c === ".") return { test: () => true, next: i + 1 };
  const lit = cp(c);
  return { test: (x) => x === lit, next: i + 1 };
}

const compiled = new Map<string, FilenamePattern | { error: string }>();

/** Compile `source`, or say why it is refused. Memoised: a layer's patterns are checked on every write. */
export function compileFilenamePattern(source: string): FilenamePattern | { error: string } {
  const hit = compiled.get(source);
  if (hit !== undefined) return hit;
  let out: FilenamePattern | { error: string };
  try {
    const src = Array.from(source);
    const items: Item[] = [];
    for (let i = src[0] === "^" ? 1 : 0; i < src.length; ) {
      // Escapes are consumed in pairs, so a `$` met here at the last index is the end anchor.
      if (src[i] === "$" && i === src.length - 1) break;
      if (items.length >= MAX_ITEMS) refuse(`it has more than ${MAX_ITEMS} items`);
      const a = atom(src, i);
      const q = quantifier(src, a.next);
      items.push({ test: a.test, min: q.min, max: q.max });
      i = q.next;
    }
    out = items;
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    out = { error: e.message };
  }
  if (compiled.size >= 512) compiled.delete(compiled.keys().next().value as string);
  compiled.set(source, out);
  return out;
}

/** True when the whole of `name` matches. Each item maps the set of reachable positions to the next
 *  set in one pass, so the cost is items x name length whatever the pattern. */
export function matchesFilename(pattern: FilenamePattern, name: string): boolean {
  const chars = Array.from(name, cp);
  const n = chars.length;
  if (n > MAX_NAME) return false;
  let reach = new Uint8Array(n + 1);
  reach[0] = 1;
  for (const item of pattern) {
    // run[p]: how many characters from p on pass this item's test.
    const run = new Uint16Array(n + 1);
    for (let p = n - 1; p >= 0; p--)
      run[p] = item.test(chars[p] as number) ? (run[p + 1] ?? 0) + 1 : 0;
    // A reachable p reaches p+min .. p+min(max, run[p]): marked as a difference array, then summed.
    const delta = new Int32Array(n + 2);
    for (let p = 0; p <= n; p++) {
      const most = Math.min(item.max, run[p] ?? 0);
      if (reach[p] !== 1 || most < item.min) continue;
      delta[p + item.min] = (delta[p + item.min] ?? 0) + 1;
      delta[p + most + 1] = (delta[p + most + 1] ?? 0) - 1;
    }
    const next = new Uint8Array(n + 1);
    for (let p = 0, open = 0; p <= n; p++) {
      open += delta[p] ?? 0;
      next[p] = open > 0 ? 1 : 0;
    }
    reach = next;
  }
  return reach[n] === 1;
}
