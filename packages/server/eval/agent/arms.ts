// The three arms of the agent eval and the tools each one may see. This table is the only place an
// arm's tool list is defined: the proxy filter, the fake client and the run loop's arm check read it.

export const ARMS = ["control", "grep", "graph"] as const;
export type Arm = (typeof ARMS)[number];

/** control has no tool at all; grep has the two text-search tools; graph is the hybrid arm. */
export const ARM_TOOLS: Readonly<Record<Arm, readonly string[]>> = {
  control: [],
  grep: ["search_text", "search_regex"],
  graph: ["vault_graph_search"],
};

/** An arm's tools plus the run's shared tools. The control arm never gets a shared tool. */
export function toolsForArm(arm: Arm, shared: readonly string[] = []): string[] {
  if (arm === "control") return [];
  const own = arm === "grep" ? ARM_TOOLS.grep : ARM_TOOLS.graph;
  return [...own, ...shared.filter((t) => !own.includes(t))];
}

/** The subset of a server's advertised tool names that `arm` may see, in the server's order. */
export function advertisedTools(
  arm: Arm,
  all: readonly string[],
  shared: readonly string[] = [],
): string[] {
  const allow = new Set(toolsForArm(arm, shared));
  return all.filter((name) => allow.has(name));
}

/** Why `advertised` is not exactly `allowed`, or undefined when the two sets are equal. */
export function armViolation(
  arm: Arm,
  allowed: readonly string[],
  advertised: readonly string[],
): string | undefined {
  const extra = advertised.filter((t) => !allowed.includes(t));
  if (extra.length > 0)
    return `${arm} arm advertised ${extra.join(", ")}, which is not one of its tools`;
  const missing = allowed.filter((t) => !advertised.includes(t));
  if (missing.length > 0) return `${arm} arm did not advertise ${missing.join(", ")}`;
  return undefined;
}
