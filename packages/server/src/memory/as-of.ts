// `as_of` on the memory read tools: epoch milliseconds, or a phrase ("last week", "March 2026").
// A phrase goes through the one temporal parser (search/temporal.ts) and resolves to the END of the
// range it names, capped at now: "as of last week" reads what was believed when last week closed.
// The parser works in UTC calendar terms, so a zone is applied around it: parse against the zone's
// wall clock, then map each wall-clock bound back to an instant.
import { err } from "@the-40-thieves/reliquary-tc-shared";
import { z } from "zod";
import { parseTemporalIntent, type TemporalRange } from "../search/temporal";

export const DEFAULT_TIMEZONE = "UTC";

/** Spread into a tool's `z.object({...})`; resolve with `resolveAsOf`. */
export const AsOfInput = {
  as_of: z
    .union([z.number().int().nonnegative(), z.string().min(1).max(120)])
    .optional()
    .describe(
      'Point in time to read at: epoch milliseconds, or a phrase such as "last week", "yesterday", "March 2026", "2026-05-05" or "before June". A phrase resolves to the end of the range it names, capped at now, and the response reports the result in as_of_resolved. Open-ended phrases ("since ...", "after ...") are refused. Default: now.',
    ),
  timezone: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "IANA time zone a phrase as_of is read in, for example Europe/Berlin. When omitted, the server's tools.defaults.timezone applies (shipped default UTC). It does not change a numeric as_of.",
    ),
};

/** What a phrase resolved to: the instant used, the range the phrase names, and the zone. */
export const AsOfResolvedSchema = z.object({
  as_of: z.number(),
  start: z.number(),
  end: z.number(),
  timezone: z.string(),
});

export interface AsOfFields {
  as_of?: number | string | undefined;
  timezone?: string | undefined;
}

export interface ResolvedAsOf {
  asOf: number;
  /** Present only when `as_of` was a phrase. */
  resolved?: z.infer<typeof AsOfResolvedSchema>;
}

// The parser reads these as "through now", so the end of the range says nothing about the phrase.
const OPEN_ENDED = /\b(?:since|after|from)\b/i;
const EXAMPLES = '"last week", "yesterday", "March 2026", "2026-05-05", "before June"';

function zoneFormatter(timeZone: string): Intl.DateTimeFormat | undefined {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
  } catch {
    return undefined;
  }
}

/** The zone's offset from UTC at an instant, in ms (positive east of Greenwich). */
function offsetAt(zone: Intl.DateTimeFormat, atMs: number): number {
  const parts = zone.formatToParts(atMs);
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((x) => x.type === type)?.value ?? 0);
  const wall = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second"),
  );
  return wall - Math.floor(atMs / 1000) * 1000;
}

/** The instant at which the zone's wall clock reads `wallMs` (a wall-clock time written as UTC). */
function wallToInstant(zone: Intl.DateTimeFormat, wallMs: number): number {
  const guess = wallMs - offsetAt(zone, wallMs);
  return wallMs - offsetAt(zone, guess);
}

/** The range a phrase names, as instants. A bare "March 2026" or "2025" is read as "in ...". */
function rangeInZone(
  phrase: string,
  nowMs: number,
  zone: Intl.DateTimeFormat,
): TemporalRange | null {
  const wallNow = nowMs + offsetAt(zone, nowMs);
  const wall = parseTemporalIntent(phrase, wallNow) ?? parseTemporalIntent(`in ${phrase}`, wallNow);
  if (!wall || !Number.isFinite(wall.start) || !Number.isFinite(wall.end)) return null;
  // "now" and the parser's open lower bound (0) are instants already, not wall-clock times.
  const toInstant = (w: number): number =>
    w === wallNow ? nowMs : w === 0 ? 0 : wallToInstant(zone, w);
  return { start: toInstant(wall.start), end: toInstant(wall.end) };
}

// The parser searches free text, so it reads the part of a phrase it knows and skips the rest:
// "before last month" loses its "before", "March 1999" becomes March of this year. Here the whole
// phrase must be one of the forms the parser reads in full, or the call is refused.
const MONTH =
  /^(?:january|february|march|april|may|june|july|august|september|october|november|december)$/;
const YEAR = /^20\d{2}$/;
const ISO_DAY = /^20\d{2}-\d{2}-\d{2}$/;
const CLOSED_PREP = /^(?:in|during|on|around|before)$/;
const PART_OF_MONTH = /^(?:early|mid|late)$/;
const RELATIVE =
  /^(?:today|yesterday|this week|last week|this month|last month|last year|\d{1,3} (?:day|week|month)s? ago)$/;

function monthAndYear(words: readonly string[]): boolean {
  const month = words.at(0) ?? "";
  const year = words.at(1);
  return words.length <= 2 && MONTH.test(month) && (year === undefined || YEAR.test(year));
}

/** Whether an ISO day names a real date: "2026-02-31" would otherwise roll over into March. */
function realDay(isoDay: string): boolean {
  const at = new Date(`${isoDay}T00:00:00Z`);
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(isoDay);
}

/** Whether the parser reads all of `text` (lower case, single spaces), not just a part of it. */
function readInFull(text: string): boolean {
  if (RELATIVE.test(text)) return true;
  const words = text.replace(/^(early|mid|late)-/, "$1 ").split(" ");
  const [first = ""] = words;
  if (PART_OF_MONTH.test(first)) return monthAndYear(words.slice(1));
  const rest = CLOSED_PREP.test(first) ? words.slice(1) : words;
  const [only = ""] = rest;
  if (rest.length === 1 && ISO_DAY.test(only)) return realDay(only);
  if (rest.length === 1 && YEAR.test(only)) return true;
  return monthAndYear(rest);
}

/**
 * explicit `timezone` > the config default (`tools.defaults.timezone`) > UTC. A number is returned
 * as given. A phrase that is open-ended or not recognised is refused, never read as "now".
 */
export function resolveAsOf(
  input: AsOfFields,
  nowMs: number,
  configTimezone?: string,
): ResolvedAsOf {
  const given = input.as_of;
  if (typeof given !== "string" && input.timezone === undefined) return { asOf: given ?? nowMs };
  const timezone = input.timezone ?? configTimezone ?? DEFAULT_TIMEZONE;
  const zone = zoneFormatter(timezone);
  if (!zone)
    throw err.invalidInput("timezone is not a known IANA time zone", {
      timezone,
      reason: "unknown_timezone",
    });
  if (typeof given !== "string") return { asOf: given ?? nowMs };
  if (OPEN_ENDED.test(given))
    throw err.invalidInput(
      `as_of names an open-ended range, which has no end to read at; use a closed phrase (${EXAMPLES}) or epoch milliseconds`,
      { as_of: given, reason: "open_ended" },
    );
  const phrase = given.toLowerCase().trim().replace(/\s+/g, " ");
  const range = readInFull(phrase) ? rangeInZone(phrase, nowMs, zone) : null;
  if (!range)
    throw err.invalidInput(
      `as_of is not a recognised time phrase; examples: ${EXAMPLES}, or epoch milliseconds`,
      { as_of: given, reason: "unparseable" },
    );
  const asOf = Math.max(0, Math.min(range.end, nowMs));
  return {
    asOf,
    resolved: { as_of: asOf, ...range, timezone: zone.resolvedOptions().timeZone },
  };
}
