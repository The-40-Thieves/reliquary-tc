// How much one confirmation covers, for a tool that changes many notes in a single call. The
// prompt shows it so the human approves a count they can see. Numbers only: nothing here is caller
// text, and a value that is not a plain non-negative integer is dropped before rendering.

/** What a tool's `confirmationScope` reports. */
export interface ConfirmationScope {
  notes: number;
  distinct_values?: number;
}

const MAX_SHOWN = 1_000_000;

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_SHOWN
    ? value
    : undefined;
}

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** `"274 notes, 53 distinct values"` for an `elicit_required` error's `details.scope`, or undefined
 *  when the error carried none or it is malformed. */
export function describeConfirmationScope(scope: unknown): string | undefined {
  if (scope === null || typeof scope !== "object") return undefined;
  const { notes, distinct_values: distinct } = scope as Record<string, unknown>;
  const n = count(notes);
  if (n === undefined) return undefined;
  const d = count(distinct);
  return d === undefined
    ? plural(n, "note")
    : `${plural(n, "note")}, ${plural(d, "distinct value")}`;
}
