// A file-name pattern from a SCHEMA.md layer: a subset of regular-expression syntax, matched by this
// module in time linear in the name. No RegExp is ever built from vault text, and nothing backtracks.
// Read: literals, `.`, `\d \w \s` (and their negations), an escaped punctuation character, classes
// `[a-z0-9_]` and `[^...]`, and one quantifier (`? * + {n} {n,} {n,m}`) per item. `^` first and `$`
// last are accepted and change nothing: the whole name must match. Groups, alternation,
// back-references, look-around and lazy quantifiers are refused, so a layer reports them.

/** A test on one code point. */
type Test = typeof digit;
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
function digit(c: number): boolean {
  return c >= 48 && c <= 57;
}
const lower = inRange("a", "z");
const upper = inRange("A", "Z");
const word: Test = (c) => digit(c) || lower(c) || upper(c) || c === cp("_");
const space: Test = (c) => c === 32 || (c >= 9 && c <= 13) || c === 0xa0;
const not =
  (t: Test): Test =>
  (c) =>
    !t(c);
const is = (c: string): Test => {
  const lit = cp(c);
  return (x) => x === lit;
};
const SHORTHAND = new Map<string, Test>([
  ["d", digit],
  ["w", word],
  ["s", space],
  ["D", not(digit)],
  ["W", not(word)],
  ["S", not(space)],
]);

class Refused extends Error {}
const refuse = (why: string): never => {
  throw new Refused(why);
};

/** The test for the escape whose letter is `c`: a shorthand class, or the punctuation itself. */
function escapeTest(c: string | undefined): Test {
  if (c === undefined) return refuse("it ends with a lone backslash");
  const short = SHORTHAND.get(c);
  if (short) return short;
  if (word(cp(c))) return refuse(`the escape \\${c} is not supported`);
  return is(c);
}

/** One member of a class at `i`: its test and the index after it. */
function classMember(src: string[], i: number): { test: Test; next: number } {
  const c = src.at(i);
  if (c === undefined) return refuse("a [ class is not closed");
  if (c === "\\") return { test: escapeTest(src.at(i + 1)), next: i + 2 };
  const hi = src.at(i + 2);
  if (src.at(i + 1) !== "-" || hi === undefined || hi === "]") return { test: is(c), next: i + 1 };
  if (hi === "\\" || cp(hi) < cp(c)) return refuse("a [ class has a range it cannot read");
  return { test: inRange(c, hi), next: i + 3 };
}

/** A class starting after its `[` at `start`. Returns the test and the index after the closing `]`. */
function classTest(src: string[], start: number): { test: Test; next: number } {
  const negated = src.at(start) === "^";
  let i = negated ? start + 1 : start;
  const tests: Test[] = [];
  // A `]` straight after the opening is a literal member.
  while (tests.length === 0 || src.at(i) !== "]") {
    const member = classMember(src, i);
    tests.push(member.test);
    i = member.next;
  }
  const any: Test = (x) => tests.some((t) => t(x));
  return { test: negated ? not(any) : any, next: i + 1 };
}

/** A count of one to four digits, or undefined. */
function count(text: string): number | undefined {
  const digits = Array.from(text, cp);
  if (digits.length === 0 || digits.length > 4 || !digits.every(digit)) return undefined;
  return Number(text);
}

/** The bounds of a `{...}` body: `n`, `n,` or `n,m`. */
function bounds(body: string): { min: number; max: number } {
  const parts = body.split(",");
  const second = parts.at(1);
  const min = count(parts.at(0) ?? "");
  const max = second === undefined ? min : second === "" ? Infinity : count(second);
  if (min === undefined || max === undefined || parts.length > 2)
    return refuse("a { count is not {n}, {n,} or {n,m}");
  if (max < min || min > MAX_COUNT || (max !== Infinity && max > MAX_COUNT))
    return refuse(`a { count is out of order or over ${MAX_COUNT}`);
  return { min, max };
}

const QUANTIFIER_START = new Set(["?", "*", "+", "{"]);

/** The quantifier at `i`, if one is there: its bounds and the index after it. */
function quantifier(src: string[], i: number): { min: number; max: number; next: number } {
  const c = src.at(i);
  let q = { min: 1, max: 1, next: i };
  if (c === "?") q = { min: 0, max: 1, next: i + 1 };
  else if (c === "*") q = { min: 0, max: Infinity, next: i + 1 };
  else if (c === "+") q = { min: 1, max: Infinity, next: i + 1 };
  else if (c === "{") {
    const close = src.indexOf("}", i);
    if (close < 0) return refuse("a { count is not {n}, {n,} or {n,m}");
    q = { ...bounds(src.slice(i + 1, close).join("")), next: close + 1 };
  }
  if (q.next !== i && QUANTIFIER_START.has(src.at(q.next) ?? ""))
    return refuse(
      "a quantifier follows a quantifier (lazy and possessive forms are not supported)",
    );
  return q;
}

/** The single-character test at `i` and the index after it. */
function atom(src: string[], i: number): { test: Test; next: number } {
  const c = src.at(i) ?? "";
  if (c === "(" || c === ")" || c === "|")
    return refuse("groups and alternation are not supported; list several patterns instead");
  if (c === "^" || c === "$")
    return refuse(`${c} is only read at the ${c === "^" ? "start" : "end"}`);
  if (QUANTIFIER_START.has(c)) return refuse(`${c} has nothing to repeat`);
  if (c === "\\") return { test: escapeTest(src.at(i + 1)), next: i + 2 };
  if (c === "[") return classTest(src, i + 1);
  if (c === ".") return { test: () => true, next: i + 1 };
  return { test: is(c), next: i + 1 };
}

function parseItems(source: string): Item[] {
  const src = Array.from(source);
  const items: Item[] = [];
  for (let i = src.at(0) === "^" ? 1 : 0; i < src.length; ) {
    // Escapes are consumed in pairs, so a `$` met here at the last index is the end anchor.
    if (src.at(i) === "$" && i === src.length - 1) break;
    if (items.length >= MAX_ITEMS) refuse(`it has more than ${MAX_ITEMS} items`);
    const a = atom(src, i);
    const q = quantifier(src, a.next);
    items.push({ test: a.test, min: q.min, max: q.max });
    i = q.next;
  }
  return items;
}

const compiled = new Map<string, FilenamePattern | { error: string }>();

/** Compile `source`, or say why it is refused. Memoised: a layer's patterns are checked on every write. */
export function compileFilenamePattern(source: string): FilenamePattern | { error: string } {
  const hit = compiled.get(source);
  if (hit !== undefined) return hit;
  let out: FilenamePattern | { error: string };
  try {
    out = parseItems(source);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    out = { error: e.message };
  }
  if (compiled.size >= 512) compiled.delete(compiled.keys().next().value as string);
  compiled.set(source, out);
  return out;
}

/** For each position, how many characters from it on pass `test` (0 at the end of the name). */
function runsOf(chars: readonly number[], test: Test): number[] {
  const fromEnd: number[] = [0];
  let streak = 0;
  for (const c of chars.toReversed()) {
    streak = test(c) ? streak + 1 : 0;
    fromEnd.push(streak);
  }
  return fromEnd.reverse();
}

/** The positions `item` can end at, given the ascending positions it can start at. Each start reaches
 *  a span of ends; starts ascend, so the spans are merged in one sweep and no end is listed twice. */
function advance(item: Item, starts: readonly number[], runs: readonly number[]): number[] {
  const ends: number[] = [];
  let covered = -1;
  for (const p of starts) {
    const most = Math.min(item.max, runs.at(p) ?? 0);
    if (most < item.min) continue;
    for (let end = Math.max(p + item.min, covered + 1); end <= p + most; end++) ends.push(end);
    covered = Math.max(covered, p + most);
  }
  return ends;
}

/** True when the whole of `name` matches. Each item maps the set of reachable positions to the next
 *  set in one pass, so the cost is items x name length whatever the pattern. */
export function matchesFilename(pattern: FilenamePattern, name: string): boolean {
  const chars = Array.from(name, cp);
  if (chars.length > MAX_NAME) return false;
  let reach: number[] = [0];
  for (const item of pattern) {
    reach = advance(item, reach, runsOf(chars, item.test));
    if (reach.length === 0) return false;
  }
  return reach.at(-1) === chars.length;
}
