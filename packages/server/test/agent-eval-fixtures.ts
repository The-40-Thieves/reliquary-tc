// Shared fixtures for the agent eval harness self-tests: a small task set, a run config and a
// fake-client profile.
import { parseRunConfig, type RunConfig } from "../eval/agent/config";
import type { FakeProfile } from "../eval/agent/fake-client";
import type { AgentTask } from "../eval/agent/tasks";

export const TASKS: AgentTask[] = Array.from({ length: 6 }, (_, i) => ({
  id: `t${i + 1}`,
  question: `Which colour does note ${i + 1} name?`,
  answer: { allOf: [`colour-${i + 1}`] },
}));

export const config = (over: Record<string, unknown> = {}): RunConfig =>
  parseRunConfig({
    model: "claude-sonnet-test",
    arms: ["control", "grep", "graph"],
    primaryContrast: { metric: "success", arm: "graph", baseline: "grep" },
    capUsd: 60,
    maxTrialUsd: 0.25,
    overshootReserveUsd: 0,
    minTasks: 1,
    ...over,
  });

/** Control never answers, grep answers the odd tasks, graph answers all of them. */
export const PROFILE: FakeProfile = {
  correct: (req) =>
    req.arm === "graph" || (req.arm === "grep" && Number(req.task.id.slice(1)) % 2 === 1),
};
