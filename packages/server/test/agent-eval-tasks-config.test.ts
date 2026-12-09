// Self-test for the agent eval harness (eval/agent): the answer check, the task file and the run
// config. Pure functions only: no model is called and nothing is spent.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseRunConfig, planTrials } from "../eval/agent/config";
import { trialId } from "../eval/agent/store";
import { type AgentTask, checkAnswer, parseTasks, promptLeaks } from "../eval/agent/tasks";
import { config, TASKS } from "./agent-eval-fixtures";

describe("agent eval: tasks and config", () => {
  it("checks the answer line, not the reasoning before it", () => {
    const task = TASKS[0] as AgentTask;
    expect(checkAnswer(task, "maybe colour-9\nANSWER: Colour-1").pass).toBe(true);
    expect(checkAnswer(task, "colour-1 was a guess\nANSWER: unknown").pass).toBe(false);
    expect(checkAnswer(task, "").pass).toBe(false);
  });

  it("does not count an accepted phrase the answer negates", () => {
    const task = TASKS[0] as AgentTask;
    expect(checkAnswer(task, "ANSWER: not colour-1").pass).toBe(false);
    expect(checkAnswer(task, "ANSWER: it isn't colour-1").pass).toBe(false);
    expect(checkAnswer(task, "ANSWER: never colour-1").pass).toBe(false);
    expect(checkAnswer(task, "ANSWER: colour-1, not colour-9").pass).toBe(true);
    expect(checkAnswer(task, "ANSWER: not colour-9 but colour-1").pass).toBe(true);
    expect(checkAnswer(task, "ANSWER: (not colour-1)").pass).toBe(false);
    expect(checkAnswer(task, "ANSWER: piano colour-1").pass).toBe(true);
  });

  it("does not find an accepted phrase inside a longer word or number", () => {
    const red = { id: "r", question: "Which colour?", answer: { allOf: ["red"] } };
    expect(checkAnswer(red, "ANSWER: hundred").pass).toBe(false);
    expect(checkAnswer(red, "ANSWER: redder").pass).toBe(false);
    expect(checkAnswer(red, "ANSWER: red.").pass).toBe(true);
    expect(checkAnswer(red, "ANSWER: hundred, then red").pass).toBe(true);
    expect(checkAnswer(TASKS[0] as AgentTask, "ANSWER: colour-10").pass).toBe(false);
    const seven = { id: "s", question: "How many?", answer: { anyOf: ["7", "seven"] } };
    expect(checkAnswer(seven, "ANSWER: 17").pass).toBe(false);
    expect(checkAnswer(seven, "ANSWER: 7 notes").pass).toBe(true);
    const accented = { id: "e", question: "Which word?", answer: { allOf: ["cafe"] } };
    expect(checkAnswer(accented, "ANSWER: decaf\u00e9cafe\u00e9").pass).toBe(false);
  });

  it("refuses a task whose question contains its own answer", () => {
    const leaky = { id: "x", question: "Is it colour-1?", answer: { allOf: ["colour-1"] } };
    expect(promptLeaks(leaky)).toEqual(["colour-1"]);
    expect(() => parseTasks([leaky], 1)).toThrow(/contains its own answer/);
    const inside = { id: "y", question: "Which of the hundred notes?", answer: { allOf: ["red"] } };
    expect(promptLeaks(inside)).toEqual([]);
    expect(parseTasks([inside], 1)).toHaveLength(1);
    expect(() => parseTasks(TASKS, 30)).toThrow(/at least 30/);
  });

  it("requires a declared primary contrast between two arms of the run", () => {
    expect(() => parseRunConfig({ model: "m", arms: ["control", "grep", "graph"] })).toThrow(
      /primaryContrast/,
    );
    expect(() =>
      config({ primaryContrast: { metric: "success", arm: "graph", baseline: "graph" } }),
    ).toThrow(/differ/);
    expect(() => config({ arms: ["grep", "graph"] })).toThrow(/control/);
    expect(parseRunConfig({ ...config(), capUsd: undefined }).capUsd).toBe(60);
  });

  it("ships an example config and task file that load, with the default cap and contrast", () => {
    const dir = join(import.meta.dirname, "../eval/agent");
    const example = parseRunConfig(
      JSON.parse(readFileSync(join(dir, "run-config.example.json"), "utf8")),
    );
    expect(example.capUsd).toBe(60);
    expect(example.primaryContrast).toEqual({ metric: "success", arm: "graph", baseline: "grep" });
    expect(example.minTasks).toBeGreaterThanOrEqual(30);
    // The planned run (60 tasks, three arms, one repetition) fits under the cap at the ceiling.
    const planned = 60 * example.arms.length * example.repetitions;
    expect(planned * example.maxTrialUsd + example.overshootReserveUsd).toBeLessThanOrEqual(
      example.capUsd,
    );
    const tasks = parseTasks(JSON.parse(readFileSync(join(dir, "tasks.example.json"), "utf8")), 1);
    expect(tasks.length).toBeGreaterThan(0);
  });

  it("plans every task in every arm, balanced within each task", () => {
    const plan = planTrials(config({ repetitions: 2 }), TASKS);
    expect(plan).toHaveLength(6 * 3 * 2);
    expect(new Set(plan.map(trialId)).size).toBe(plan.length);
    expect(
      plan
        .slice(0, 3)
        .map((k) => k.arm)
        .sort(),
    ).toEqual(["control", "graph", "grep"]);
    expect(new Set(plan.slice(0, 3).map((k) => k.taskId)).size).toBe(1);
  });
});
