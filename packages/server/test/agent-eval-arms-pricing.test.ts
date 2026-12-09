// Self-test for the agent eval harness (eval/agent): the arm tool lists and the price table. Pure
// functions only: no model is called and nothing is spent.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ARM_TOOLS, ARMS, advertisedTools, toolsForArm } from "../eval/agent/arms";
import { chargedUsd, computeCost, PRICE_TABLE, priceFor } from "../eval/agent/pricing";

const flatTools = (): string[] =>
  readFileSync(join(import.meta.dirname, "registered-tools.txt"), "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

describe("agent eval: arms", () => {
  it("advertises only the arm's own tools out of the full flat tool list", () => {
    const all = flatTools();
    expect(all.length).toBeGreaterThan(100);
    expect(advertisedTools("control", all)).toEqual([]);
    expect(advertisedTools("grep", all).sort()).toEqual(["search_regex", "search_text"]);
    expect(advertisedTools("graph", all)).toEqual(["vault_graph_search"]);
  });

  it("names only tools the server registers, and no arm shares a retrieval tool", () => {
    const registered = new Set(flatTools());
    for (const arm of ARMS) for (const t of ARM_TOOLS[arm]) expect(registered.has(t)).toBe(true);
    const overlap = ARM_TOOLS.grep.filter((t) => ARM_TOOLS.graph.includes(t));
    expect(overlap).toEqual([]);
  });

  it("adds shared tools to the retrieval arms but never to the control arm", () => {
    expect(toolsForArm("control", ["read_note"])).toEqual([]);
    expect(toolsForArm("graph", ["read_note"])).toEqual(["vault_graph_search", "read_note"]);
  });
});

describe("agent eval: pricing", () => {
  it("computes cost from token usage and the one price table", () => {
    const price = priceFor("claude-sonnet-test-20260101");
    expect(price).toBe(PRICE_TABLE["claude-sonnet"]);
    const cost = computeCost({
      "claude-sonnet-test": { input: 1_000_000, output: 100_000, cacheWrite: 0, cacheRead: 0 },
    });
    expect(cost.unpriced).toEqual([]);
    expect(cost.usd).toBeCloseTo(
      (price?.inputPerMTok ?? 0) + 0.1 * (price?.outputPerMTok ?? 0),
      10,
    );
  });

  it("prices an unknown model at the table maximum and names it", () => {
    const cost = computeCost({
      "mystery-model": { input: 1_000_000, output: 0, cacheWrite: 0, cacheRead: 0 },
    });
    const max = Math.max(...Object.values(PRICE_TABLE).map((p) => p.inputPerMTok));
    expect(cost.unpriced).toEqual(["mystery-model"]);
    expect(cost.usd).toBeCloseTo(max, 10);
  });

  it("charges the larger of the computed and the client-reported cost", () => {
    expect(chargedUsd({ computedUsd: 0.1, reportedUsd: 0.3, ceilingUsd: 1, costKnown: true })).toBe(
      0.3,
    );
    expect(chargedUsd({ computedUsd: 0.1, ceilingUsd: 1, costKnown: true })).toBe(0.1);
    // A trial that reported no usage (timeout, unparseable output) is charged its full ceiling.
    expect(chargedUsd({ computedUsd: 0, ceilingUsd: 1, costKnown: false })).toBe(1);
  });
});
