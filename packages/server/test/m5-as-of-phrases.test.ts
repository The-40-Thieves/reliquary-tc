// `as_of` as a phrase on the memory read tools (get_entity, query_entity_graph). A phrase resolves
// through search/temporal.ts to the END of the range it names, capped at now, in the configured
// zone (tools.defaults.timezone, default UTC) or the call's own `timezone`. Open-ended phrases
// ("since ...", "after ...") and unparseable ones are refused; a numeric as_of is untouched.
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it } from "vitest";
import { ToolRegistry } from "../src/mcp/registry";
import { resolveAsOf } from "../src/memory/as-of";
import { wireM5Tools } from "../src/runtime/m5-wiring";
import { memoryVaultAccessors } from "../src/runtime/memory-vault-accessors";
import { VaultRegistry } from "../src/vault/registry";
import { type M5Vault, type M5VaultOptions, makeM5Vault } from "./m5-helpers";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Monday 2026-06-15 12:00:00 UTC. */
const NOW = Date.UTC(2026, 5, 15, 12);
const JUNE_14_END = Date.UTC(2026, 5, 15) - 1;

function reasonOf(fn: () => unknown): unknown {
  try {
    fn();
  } catch (e) {
    const x = e as { code?: string; details?: { reason?: string } };
    return { code: x.code, reason: x.details?.reason };
  }
  return "did not throw";
}

describe("resolveAsOf: phrase to instant", () => {
  it("a number passes through untouched, with nothing to echo", () => {
    expect(resolveAsOf({ as_of: 1234 }, NOW)).toEqual({ asOf: 1234 });
    expect(resolveAsOf({ as_of: NOW + DAY }, NOW)).toEqual({ asOf: NOW + DAY });
  });

  it("no as_of is now", () => {
    expect(resolveAsOf({}, NOW)).toEqual({ asOf: NOW });
  });

  it("resolves to the END of the named range and echoes range and zone", () => {
    expect(resolveAsOf({ as_of: "last week" }, NOW)).toEqual({
      asOf: NOW - 7 * DAY,
      resolved: {
        as_of: NOW - 7 * DAY,
        start: NOW - 14 * DAY,
        end: NOW - 7 * DAY,
        timezone: "UTC",
      },
    });
    expect(resolveAsOf({ as_of: "yesterday" }, NOW).asOf).toBe(JUNE_14_END);
    expect(resolveAsOf({ as_of: "last month" }, NOW).asOf).toBe(Date.UTC(2026, 5, 1) - 1);
    expect(resolveAsOf({ as_of: "before 2026-03-10" }, NOW).asOf).toBe(Date.UTC(2026, 2, 10) - 1);
  });

  it("caps a range that ends in the future at now, and still echoes the uncapped range", () => {
    const r = resolveAsOf({ as_of: "in June 2026" }, NOW);
    expect(r.asOf).toBe(NOW);
    expect(r.resolved).toEqual({
      as_of: NOW,
      start: Date.UTC(2026, 5, 1),
      end: Date.UTC(2026, 6, 1) - 1,
      timezone: "UTC",
    });
    expect(resolveAsOf({ as_of: "2031-01-01" }, NOW).asOf).toBe(NOW);
    expect(resolveAsOf({ as_of: "today" }, NOW).asOf).toBe(NOW);
  });

  it("accepts a bare month, year or date (no preposition)", () => {
    expect(resolveAsOf({ as_of: "March 2026" }, NOW).asOf).toBe(Date.UTC(2026, 3, 1) - 1);
    expect(resolveAsOf({ as_of: "May" }, NOW).asOf).toBe(Date.UTC(2026, 5, 1) - 1);
    expect(resolveAsOf({ as_of: "2025" }, NOW).asOf).toBe(Date.UTC(2026, 0, 1) - 1);
    expect(resolveAsOf({ as_of: "2026-05-05" }, NOW).asOf).toBe(Date.UTC(2026, 4, 6) - 1);
  });

  it("timezone: UTC by default, the config default next, the per-call value first", () => {
    // 2026-06-15 12:00Z is 21:00 in Tokyo (UTC+9) and 08:00 in New York (EDT, UTC-4).
    const tokyoEnd = Date.UTC(2026, 5, 15) - 9 * HOUR - 1;
    const newYorkEnd = Date.UTC(2026, 5, 15) + 4 * HOUR - 1;
    expect(resolveAsOf({ as_of: "yesterday" }, NOW).resolved?.timezone).toBe("UTC");
    const viaConfig = resolveAsOf({ as_of: "yesterday" }, NOW, "Asia/Tokyo");
    expect(viaConfig.asOf).toBe(tokyoEnd);
    expect(viaConfig.resolved).toMatchObject({ start: tokyoEnd - DAY + 1, timezone: "Asia/Tokyo" });
    const viaCall = resolveAsOf(
      { as_of: "yesterday", timezone: "America/New_York" },
      NOW,
      "Asia/Tokyo",
    );
    expect(viaCall.asOf).toBe(newYorkEnd);
    expect(viaCall.resolved?.timezone).toBe("America/New_York");
    // A range that ends "now" ends at the real now in every zone.
    expect(resolveAsOf({ as_of: "this month", timezone: "Asia/Tokyo" }, NOW).asOf).toBe(NOW);
  });

  it("a zone's own calendar decides which day a date names", () => {
    // 2026-06-16 00:30 in Tokyo is still 2026-06-15 in UTC.
    const now = Date.UTC(2026, 5, 15, 15, 30);
    expect(resolveAsOf({ as_of: "yesterday" }, now).asOf).toBe(JUNE_14_END);
    expect(resolveAsOf({ as_of: "yesterday", timezone: "Asia/Tokyo" }, now).asOf).toBe(
      Date.UTC(2026, 5, 15, 15) - 1,
    );
  });

  it("refuses a phrase the parser would only read in part", () => {
    // Each of these parses, but to another instant: "before" is dropped on a relative form, a year
    // outside 20xx is skipped for the current one, and trailing words are ignored.
    for (const phrase of [
      "before last month",
      "before yesterday",
      "March 1999",
      "in 1999",
      "last week of March",
      "yesterday morning",
      "2026-02-31",
      "before 2026-13-01",
    ])
      expect(reasonOf(() => resolveAsOf({ as_of: phrase }, NOW))).toEqual({
        code: "invalid_input",
        reason: "unparseable",
      });
    expect(resolveAsOf({ as_of: "  Before   March 2026 " }, NOW).asOf).toBe(
      Date.UTC(2026, 2, 1) - 1,
    );
    expect(resolveAsOf({ as_of: "late May" }, NOW).asOf).toBe(Date.UTC(2026, 5, 1) - 1);
    expect(resolveAsOf({ as_of: "last year" }, NOW).asOf).toBe(Date.UTC(2026, 0, 1) - 1);
    expect(resolveAsOf({ as_of: "2 weeks ago" }, NOW).resolved).toBeDefined();
  });
  it("refuses an open-ended phrase, an unparseable one and an unknown zone", () => {
    for (const phrase of ["since March", "after 2026-01-01", "from last week", "Since 2025"])
      expect(reasonOf(() => resolveAsOf({ as_of: phrase }, NOW))).toEqual({
        code: "invalid_input",
        reason: "open_ended",
      });
    for (const phrase of ["whenever", "1750000000000", "  "])
      expect(reasonOf(() => resolveAsOf({ as_of: phrase }, NOW))).toEqual({
        code: "invalid_input",
        reason: "unparseable",
      });
    expect(
      reasonOf(() => resolveAsOf({ as_of: "yesterday", timezone: "Mars/Olympus" }, NOW)),
    ).toEqual({ code: "invalid_input", reason: "unknown_timezone" });
    expect(reasonOf(() => resolveAsOf({ as_of: 5, timezone: "Mars/Olympus" }, NOW))).toEqual({
      code: "invalid_input",
      reason: "unknown_timezone",
    });
  });
});

// One entity whose `employer` fact changes twice: IBM (10 days ago), Google (3 days ago), and a
// `city` fact added on 2026-06-14 20:00Z (yesterday in UTC, already today in Tokyo). The graph tool
// does not return its seed, so it reaches her from a second entity, Hub.
interface Seeded {
  v: M5Vault;
  id: string;
  hub: string;
}

async function entity(v: M5Vault, name: string): Promise<string> {
  const made = await v.call(
    "create_entity",
    { vault: "test", type: "person", name },
    { now: () => NOW - 20 * DAY },
  );
  if (!made.ok) throw new Error(`create_entity failed: ${JSON.stringify(made.error)}`);
  return (made.data as { entity_id: string }).entity_id;
}

async function seed(opts: M5VaultOptions = {}): Promise<Seeded> {
  const v = makeM5Vault(opts);
  const id = await entity(v, "Ada");
  const hub = await entity(v, "Hub");
  const link = { vault: "test", source_id: hub, target_id: id, relation_type: "knows" };
  if (!(await v.call("link_entities", link)).ok) throw new Error("link_entities failed");
  const facts: [string, string, number][] = [
    ["works at IBM", "employer", NOW - 10 * DAY],
    ["works at Google", "employer", NOW - 3 * DAY],
    ["lives in Kyoto", "city", Date.UTC(2026, 5, 14, 20)],
  ];
  for (const [observation, key, ms] of facts) {
    const r = await v.call(
      "add_observation",
      { vault: "test", entity_id: id, observation, key },
      { now: () => ms },
    );
    if (!r.ok) throw new Error(`add_observation failed: ${JSON.stringify(r.error)}`);
  }
  return { v, id, hub };
}

type Tool = "get_entity" | "query_entity_graph";
interface Read {
  ok: boolean;
  error?: { code?: string; details?: Record<string, unknown> };
  data: Record<string, unknown>;
  texts: string[];
}

/** Reads Ada through either tool: directly, or as the node a walk from Hub returns. */
async function read({ v, id, hub }: Seeded, tool: Tool, args: object): Promise<Read> {
  const input =
    tool === "get_entity"
      ? { vault: "test", entity_id: id, ...args }
      : { vault: "test", seed_entity_id: hub, ...args };
  const r = await v.call(tool, input, { now: () => NOW });
  if (!r.ok) return { ok: false, error: r.error as Read["error"], data: {}, texts: [] };
  const data = r.data as Record<string, unknown>;
  const node =
    tool === "get_entity"
      ? data
      : (data.items as Record<string, unknown>[]).find((n) => n.entity_id === id);
  const observations = (node?.observations ?? []) as { text: string }[];
  return { ok: true, data, texts: observations.map((o) => o.text).sort() };
}

describe.each<Tool>(["get_entity", "query_entity_graph"])("%s: as_of as a phrase", (tool) => {
  it("a phrase returns the same rows as the equivalent number, and echoes what it resolved to", async () => {
    const s = await seed();
    try {
      const phrase = await read(s, tool, { as_of: "last week" });
      const numeric = await read(s, tool, { as_of: NOW - 7 * DAY });
      expect(phrase.texts).toEqual(["works at IBM"]);
      expect(phrase.texts).toEqual(numeric.texts);
      expect(phrase.data.as_of).toBe(NOW - 7 * DAY);
      expect(phrase.data.as_of_resolved).toEqual({
        as_of: NOW - 7 * DAY,
        start: NOW - 14 * DAY,
        end: NOW - 7 * DAY,
        timezone: "UTC",
      });
    } finally {
      s.v.cleanup();
    }
  });

  it("a numeric as_of behaves exactly as before: same rows, same as_of, no echo", async () => {
    const s = await seed();
    try {
      const past = await read(s, tool, { as_of: NOW - 5 * DAY });
      expect(past.texts).toEqual(["works at IBM"]);
      expect(past.data.as_of).toBe(NOW - 5 * DAY);
      expect("as_of_resolved" in past.data).toBe(false);
      const future = await read(s, tool, { as_of: NOW + 30 * DAY });
      expect(future.data.as_of).toBe(NOW + 30 * DAY);
      const omitted = await read(s, tool, {});
      expect(omitted.texts).toEqual(["lives in Kyoto", "works at Google"]);
      expect(omitted.data.as_of).toBe(NOW);
      expect("as_of_resolved" in omitted.data).toBe(false);
      expect((await read(s, tool, { as_of: -1 })).error?.code).toBe("validation_error");
      expect((await read(s, tool, { as_of: 1.5 })).error?.code).toBe("validation_error");
    } finally {
      s.v.cleanup();
    }
  });

  it("caps a range that ends in the future at now", async () => {
    const s = await seed();
    try {
      const r = await read(s, tool, { as_of: "June 2026" });
      expect(r.data.as_of).toBe(NOW);
      expect(r.texts).toEqual(["lives in Kyoto", "works at Google"]);
    } finally {
      s.v.cleanup();
    }
  });

  it("timezone: UTC by default, tools.defaults.timezone next, the call's timezone first", async () => {
    const utc = await seed();
    const tokyo = await seed({ timezone: "Asia/Tokyo" });
    try {
      // The Kyoto fact was added yesterday in UTC but today in Tokyo.
      const byDefault = await read(utc, tool, { as_of: "yesterday" });
      expect(byDefault.texts).toEqual(["lives in Kyoto", "works at Google"]);
      const byConfig = await read(tokyo, tool, { as_of: "yesterday" });
      expect(byConfig.texts).toEqual(["works at Google"]);
      expect(byConfig.data.as_of_resolved).toMatchObject({ timezone: "Asia/Tokyo" });
      const byCall = await read(tokyo, tool, { as_of: "yesterday", timezone: "UTC" });
      expect(byCall.texts).toEqual(["lives in Kyoto", "works at Google"]);
      expect(byCall.data.as_of_resolved).toMatchObject({ timezone: "UTC" });
    } finally {
      utc.v.cleanup();
      tokyo.v.cleanup();
    }
  });

  it("refuses an open-ended or unparseable phrase instead of reading as of now", async () => {
    const s = await seed();
    try {
      const since = await read(s, tool, { as_of: "since last week" });
      expect(since.error?.code).toBe("invalid_input");
      expect(since.error?.details).toMatchObject({
        as_of: "since last week",
        reason: "open_ended",
      });
      const after = await read(s, tool, { as_of: "after 2026-06-01" });
      expect(after.error?.details).toMatchObject({ reason: "open_ended" });
      const junk = await read(s, tool, { as_of: "whenever" });
      expect(junk.error?.details).toMatchObject({ as_of: "whenever", reason: "unparseable" });
      const zone = await read(s, tool, { as_of: "yesterday", timezone: "Mars/Olympus" });
      expect(zone.error?.details).toMatchObject({ reason: "unknown_timezone" });
    } finally {
      s.v.cleanup();
    }
  });

  it("response_format=concise still echoes what a phrase resolved to", async () => {
    const s = await seed();
    try {
      const r = await read(s, tool, { as_of: "last week", response_format: "concise" });
      expect(r.texts).toEqual(["works at IBM"]);
      expect("as_of" in r.data).toBe(false);
      expect(r.data.as_of_resolved).toMatchObject({ as_of: NOW - 7 * DAY, timezone: "UTC" });
      const numeric = await read(s, tool, { as_of: NOW - DAY, response_format: "concise" });
      expect("as_of_resolved" in numeric.data).toBe(false);
    } finally {
      s.v.cleanup();
    }
  });
});

describe("tools.defaults.timezone", () => {
  it("defaults to UTC and refuses a zone the runtime does not know", () => {
    const base = { vaults: [{ id: "test", path: "/v" }] };
    expect(ServerConfigSchema.parse(base).tools.defaults.timezone).toBe("UTC");
    const bad = { ...base, tools: { defaults: { timezone: "Mars/Olympus" } } };
    expect(ServerConfigSchema.safeParse(bad).success).toBe(false);
  });

  it("reaches the memory read tools through the production M5 wiring", async () => {
    const { v, id } = await seed();
    try {
      const config = ServerConfigSchema.parse({
        vaults: [{ id: "test", path: v.root }],
        cacheDir: v.cacheDir,
        tools: { defaults: { timezone: "Asia/Tokyo" } },
      });
      const registry = new ToolRegistry({ rootResolver: () => v.root });
      const vaultRegistry = new VaultRegistry([{ id: "test", path: v.root }]);
      wireM5Tools(
        { registry, config, vaultRegistry, reindex() {}, deindex() {} },
        memoryVaultAccessors({
          memoryFolderByVault: new Map(),
          supersededInNoteByVault: new Map(),
          traceFolderByVault: new Map(),
          memoryDefenseByVault: new Map(),
        }),
      );
      const r = await registry.dispatch(
        "get_entity",
        { vault: "test", entity_id: id, as_of: "yesterday" },
        v.ctx({ now: () => NOW }),
      );
      if (!r.ok) throw new Error(JSON.stringify(r.error));
      expect((r.data as { as_of_resolved: unknown }).as_of_resolved).toMatchObject({
        timezone: "Asia/Tokyo",
      });
    } finally {
      v.cleanup();
    }
  });
});
