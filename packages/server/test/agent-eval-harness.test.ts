// Self-test for the agent eval harness (eval/agent). Everything here runs against the fake client:
// no model is called and nothing is spent. It pins the properties a paid run depends on: each arm
// sees only its own tools, the spend cap stops the run before the next trial, a stopped run resumes
// without repeating a recorded trial, and a control arm that answers is reported as leakage.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ARM_TOOLS, ARMS, advertisedTools, toolsForArm } from "../eval/agent/arms";
import { parseRunConfig, planTrials, type RunConfig } from "../eval/agent/config";
import { type FakeProfile, makeFakeClient } from "../eval/agent/fake-client";
import { chargedUsd, computeCost, PRICE_TABLE, priceFor } from "../eval/agent/pricing";
import { renderTable, summarize } from "../eval/agent/report";
import { runTrials } from "../eval/agent/runner";
import { acquireRunLock, loadRecords, lostUsd, pendingTrials, trialId } from "../eval/agent/store";
import { type AgentTask, checkAnswer, parseTasks, promptLeaks } from "../eval/agent/tasks";
import { makeTempDir, rmTemp } from "./tmp";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmTemp(d);
});
const tempRun = (): string => {
  const d = makeTempDir("agent-eval-");
  dirs.push(d);
  return d;
};

const TASKS: AgentTask[] = Array.from({ length: 6 }, (_, i) => ({
  id: `t${i + 1}`,
  question: `Which colour does note ${i + 1} name?`,
  answer: { allOf: [`colour-${i + 1}`] },
}));

const config = (over: Record<string, unknown> = {}): RunConfig =>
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
const PROFILE: FakeProfile = {
  correct: (req) =>
    req.arm === "graph" || (req.arm === "grep" && Number(req.task.id.slice(1)) % 2 === 1),
};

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

  it("refuses a task whose question contains its own answer", () => {
    const leaky = { id: "x", question: "Is it colour-1?", answer: { allOf: ["colour-1"] } };
    expect(promptLeaks(leaky)).toEqual(["colour-1"]);
    expect(() => parseTasks([leaky], 1)).toThrow(/contains its own answer/);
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

describe("agent eval: run loop against the fake client", () => {
  it("runs every arm end to end, records each trial and writes the declared contrast first", () => {
    const runDir = tempRun();
    const client = makeFakeClient(PROFILE);
    const log: string[] = [];
    let logAtFirstCall = -1;
    const spy = {
      ...client,
      runTrial: (req: Parameters<typeof client.runTrial>[0]) => {
        if (logAtFirstCall < 0) {
          logAtFirstCall = log.length;
          const saved = JSON.parse(readFileSync(join(runDir, "run-config.json"), "utf8"));
          expect(saved.config.primaryContrast).toEqual({
            metric: "success",
            arm: "graph",
            baseline: "grep",
          });
        }
        return client.runTrial(req);
      },
    };
    const res = runTrials({
      runDir,
      config: config(),
      tasks: TASKS,
      client: spy,
      log: (s) => log.push(s),
    });
    expect(res.status).toBe("complete");
    expect(res.ran).toBe(18);
    expect(loadRecords(runDir)).toHaveLength(18);
    // The trial count and the maximum possible cost are printed before the first request.
    const preflight = log.slice(0, logAtFirstCall).join("\n");
    expect(preflight).toMatch(/18 trials/);
    expect(preflight).toMatch(/maximum possible cost: 4\.50 USD/);
    for (const r of loadRecords(runDir)) {
      expect(r.client).toBe("fake");
      expect(r.advertisedTools).toEqual([...ARM_TOOLS[r.arm]]);
      expect(r.toolCalls.every((c) => ARM_TOOLS[r.arm].includes(c.tool))).toBe(true);
      expect(Object.keys(r.usageByModel)).toEqual(["claude-sonnet-test"]);
    }
  });

  it("stops before the next trial would exceed the cap", () => {
    const runDir = tempRun();
    // Each fake trial costs 0.10 USD; with a 0.25 ceiling per trial a 0.50 cap admits three trials
    // (0 + 0.25 <= 0.50, 0.10 + 0.25 <= 0.50, 0.20 + 0.25 <= 0.50, 0.30 + 0.25 > 0.50).
    const client = makeFakeClient({ ...PROFILE, costUsd: 0.1 });
    const res = runTrials({
      runDir,
      config: config({ capUsd: 0.5 }),
      tasks: TASKS,
      client,
      log: () => {},
    });
    expect(res.status).toBe("cap-reached");
    expect(res.ran).toBe(3);
    expect(res.spentUsd).toBeCloseTo(0.3, 10);
    expect(res.spentUsd + 0.25).toBeGreaterThan(0.5);
    expect(client.calls()).toBe(3);
  });

  it("keeps the overshoot reserve out of reach of the trials", () => {
    const runDir = tempRun();
    const client = makeFakeClient({ ...PROFILE, costUsd: 0.1 });
    const cfg = config({ capUsd: 0.5, overshootReserveUsd: 0.2 });
    const res = runTrials({ runDir, config: cfg, tasks: TASKS, client, log: () => {} });
    expect(res.ran).toBe(1);
    expect(res.status).toBe("cap-reached");
  });

  it("resumes a stopped run without repeating a recorded trial", () => {
    const runDir = tempRun();
    const first = makeFakeClient(PROFILE);
    const a = runTrials({
      runDir,
      config: config(),
      tasks: TASKS,
      client: first,
      maxNewTrials: 7,
      log: () => {},
    });
    expect(a.status).toBe("max-trials");
    expect(first.calls()).toBe(7);
    const before = new Map(loadRecords(runDir).map((r) => [r.id, r.finishedAt]));
    const second = makeFakeClient(PROFILE);
    const b = runTrials({ runDir, config: config(), tasks: TASKS, client: second, log: () => {} });
    expect(b.status).toBe("complete");
    expect(b.skipped).toBe(7);
    expect(second.calls()).toBe(11);
    const after = loadRecords(runDir);
    expect(after).toHaveLength(18);
    for (const [id, finishedAt] of before)
      expect(after.find((r) => r.id === id)?.finishedAt).toBe(finishedAt);
    // Spend carries across the resume: the cap covers the whole run directory.
    expect(b.spentUsd).toBeCloseTo(
      after.reduce((n, r) => n + r.chargedUsd, 0),
      10,
    );
  });

  it("charges a trial that started but left no record at its full ceiling, then reruns it", () => {
    const runDir = tempRun();
    const boom = makeFakeClient({
      ...PROFILE,
      costUsd: 0.1,
      onCall: (n) => {
        if (n === 3) throw new Error("killed mid-trial");
      },
    });
    expect(() =>
      runTrials({ runDir, config: config(), tasks: TASKS, client: boom, log: () => {} }),
    ).toThrow(/killed mid-trial/);
    expect(pendingTrials(runDir)).toHaveLength(1);
    const next = makeFakeClient({ ...PROFILE, costUsd: 0.1 });
    const res = runTrials({ runDir, config: config(), tasks: TASKS, client: next, log: () => {} });
    expect(res.status).toBe("complete");
    expect(next.calls()).toBe(16);
    expect(res.spentUsd).toBeCloseTo(18 * 0.1 + 0.25, 10);
    expect(pendingTrials(runDir)).toHaveLength(0);
  });

  it("aborts without a record when the client itself fails, and charges the attempt on resume", () => {
    const runDir = tempRun();
    const broken = makeFakeClient({
      ...PROFILE,
      patch: () => ({ costKnown: false, usageByModel: {}, finalText: "", exit: 1 }),
    });
    const res = runTrials({
      runDir,
      config: config(),
      tasks: TASKS,
      client: broken,
      log: () => {},
    });
    expect(res.status).toBe("aborted");
    expect(res.reason).toMatch(/produced no result \(exit 1\)/);
    expect(broken.calls()).toBe(1);
    expect(loadRecords(runDir)).toHaveLength(0);
    expect(pendingTrials(runDir)).toHaveLength(1);
    const next = runTrials({
      runDir,
      config: config(),
      tasks: TASKS,
      client: makeFakeClient({ ...PROFILE, costUsd: 0.1 }),
      log: () => {},
    });
    expect(next.spentUsd).toBeCloseTo(18 * 0.1 + 0.25, 10);
  });

  it("records a timed-out trial as a failure charged at its full ceiling", () => {
    const runDir = tempRun();
    const slow = makeFakeClient({
      ...PROFILE,
      patch: () => ({ costKnown: false, usageByModel: {}, finalText: "", timedOut: true }),
    });
    const res = runTrials({
      runDir,
      config: config(),
      tasks: TASKS.slice(0, 1),
      client: slow,
      log: () => {},
    });
    expect(res.status).toBe("complete");
    expect(res.spentUsd).toBeCloseTo(3 * 0.25, 10);
    expect(loadRecords(runDir).every((r) => !r.pass && r.timedOut && !r.costKnown)).toBe(true);
  });

  it("refuses to resume a run directory under a different config, task set or client", () => {
    const runDir = tempRun();
    const opts = {
      runDir,
      tasks: TASKS,
      client: makeFakeClient(PROFILE),
      maxNewTrials: 1,
      log: () => {},
    };
    runTrials({ ...opts, config: config() });
    expect(() => runTrials({ ...opts, config: config({ capUsd: 10 }) })).toThrow(/different run/);
    expect(() => runTrials({ ...opts, config: config(), tasks: TASKS.slice(1) })).toThrow(
      /different run/,
    );
    const live = { ...makeFakeClient(PROFILE), kind: "live" as const };
    expect(() => runTrials({ ...opts, config: config(), client: live })).toThrow(/different run/);
  });

  it("aborts when a client advertises a tool outside the arm", () => {
    const runDir = tempRun();
    const client = makeFakeClient({ ...PROFILE, advertise: (req) => [...req.tools, "read_note"] });
    const res = runTrials({ runDir, config: config(), tasks: TASKS, client, log: () => {} });
    expect(res.status).toBe("aborted");
    expect(res.reason).toMatch(/advertised read_note/);
    expect(client.calls()).toBe(1);
    expect(loadRecords(runDir)[0]?.armViolation).toMatch(/read_note/);
  });

  it("writes each record atomically and leaves no temp file behind", () => {
    const runDir = tempRun();
    runTrials({
      runDir,
      config: config(),
      tasks: TASKS.slice(0, 1),
      client: makeFakeClient(PROFILE),
      log: () => {},
    });
    const files = readdirSync(join(runDir, "trials"));
    expect(files.sort()).toEqual([
      "t1__control__r1.json",
      "t1__graph__r1.json",
      "t1__grep__r1.json",
    ]);
  });
});

describe("agent eval: run identity and the run-directory lock", () => {
  const quiet = { tasks: TASKS, log: () => {} };
  const live = (fingerprint: string) => ({
    ...makeFakeClient(PROFILE),
    kind: "live" as const,
    fingerprint,
  });

  it("refuses to resume a live run under a different server config", () => {
    const runDir = tempRun();
    runTrials({ ...quiet, runDir, config: config(), client: live("aaa"), maxNewTrials: 1 });
    const saved = JSON.parse(readFileSync(join(runDir, "run-config.json"), "utf8"));
    expect(saved.serverConfigSha256).toBe("aaa");
    expect(() =>
      runTrials({ ...quiet, runDir, config: config(), client: live("bbb"), maxNewTrials: 1 }),
    ).toThrow(/different run \(its serverConfigSha256 differs\)/);
    const again = live("aaa");
    runTrials({ ...quiet, runDir, config: config(), client: again, maxNewTrials: 1 });
    expect(again.calls()).toBe(1);
  });

  it("locks the run directory against a second invocation and releases it afterwards", () => {
    const runDir = tempRun();
    const release = acquireRunLock(runDir);
    expect(() => acquireRunLock(runDir)).toThrow(/run\.lock/);
    const client = makeFakeClient(PROFILE);
    expect(() => runTrials({ ...quiet, runDir, config: config(), client })).toThrow(
      `already in use by pid ${process.pid}`,
    );
    expect(client.calls()).toBe(0);
    release();
    expect(runTrials({ ...quiet, runDir, config: config(), client }).status).toBe("complete");
    expect(existsSync(join(runDir, "run.lock"))).toBe(false);
  });

  it("releases the lock when a trial throws", () => {
    const runDir = tempRun();
    const boom = makeFakeClient({
      ...PROFILE,
      onCall: () => {
        throw new Error("killed mid-trial");
      },
    });
    expect(() => runTrials({ ...quiet, runDir, config: config(), client: boom })).toThrow(
      /killed mid-trial/,
    );
    expect(existsSync(join(runDir, "run.lock"))).toBe(false);
  });

  it("names the holder of a lock it did not take, and never takes it over", () => {
    const runDir = tempRun();
    const holder = { pid: 4242, host: "elsewhere", startedAt: "2026-01-01T00:00:00.000Z" };
    writeFileSync(join(runDir, "run.lock"), JSON.stringify(holder));
    const client = makeFakeClient(PROFILE);
    expect(() => runTrials({ ...quiet, runDir, config: config(), client })).toThrow(
      /pid 4242 on elsewhere since 2026-01-01T00:00:00\.000Z.*delete .*run\.lock/s,
    );
    expect(client.calls()).toBe(0);
    expect(JSON.parse(readFileSync(join(runDir, "run.lock"), "utf8"))).toEqual(holder);
  });
});

describe("agent eval: report", () => {
  const run = (profile: FakeProfile): string => {
    const runDir = tempRun();
    runTrials({
      runDir,
      config: config(),
      tasks: TASKS,
      client: makeFakeClient(profile),
      log: () => {},
    });
    return runDir;
  };

  it("counts the charge for an attempt that left no record in the report's total", () => {
    const runDir = tempRun();
    const boom = makeFakeClient({
      ...PROFILE,
      costUsd: 0.1,
      onCall: (n) => {
        if (n === 3) throw new Error("killed mid-trial");
      },
    });
    const opts = { runDir, config: config(), tasks: TASKS, log: () => {} };
    expect(() => runTrials({ ...opts, client: boom })).toThrow(/killed mid-trial/);
    runTrials({ ...opts, client: makeFakeClient({ ...PROFILE, costUsd: 0.1 }) });
    const s = summarize(loadRecords(runDir), config(), TASKS, lostUsd(runDir));
    expect(s.lostAttemptsUsd).toBeCloseTo(0.25, 10);
    expect(s.chargedUsd).toBeCloseTo(18 * 0.1 + 0.25, 10);
    expect(renderTable(s)).toMatch(/0\.25 USD for attempts that left no record/);
  });

  it("reports per-arm outcomes and marks the declared contrast as primary", () => {
    const s = summarize(loadRecords(run(PROFILE)), config(), TASKS);
    expect(s.complete).toBe(true);
    expect(s.perArm.control.successRate).toBe(0);
    expect(s.perArm.grep.successRate).toBeCloseTo(0.5, 10);
    expect(s.perArm.graph.successRate).toBe(1);
    const primary = s.contrasts.filter((c) => c.primary);
    expect(primary).toHaveLength(1);
    expect(primary[0]).toMatchObject({ arm: "graph", baseline: "grep", metric: "success", n: 6 });
    expect(primary[0]?.meanDelta).toBeCloseTo(0.5, 10);
    expect(primary[0]?.ci.lo).toBeLessThanOrEqual(0.5);
    expect(primary[0]?.p).toBeGreaterThan(0);
    expect(s.leakage.flagged).toBe(false);
    expect(s.leakage.leakedTasks).toEqual([]);
    expect(Object.keys(s.modelUsage)).toEqual(["claude-sonnet-test"]);
    const table = renderTable(s);
    expect(table).toMatch(/DRY RUN/);
    expect(table).toMatch(/graph vs grep.*primary/);
  });

  it("flags a control arm that answers from knowledge it should not have", () => {
    const leaky: FakeProfile = {
      correct: (req) => req.arm !== "control" || ["t1", "t2", "t3"].includes(req.task.id),
    };
    const s = summarize(loadRecords(run(leaky)), config(), TASKS);
    expect(s.leakage.controlSuccessRate).toBeCloseTo(0.5, 10);
    expect(s.leakage.leakedTasks).toEqual(["t1", "t2", "t3"]);
    expect(s.leakage.flagged).toBe(true);
    expect(s.leakage.primaryExcludingLeaked?.n).toBe(3);
    expect(renderTable(s)).toMatch(/LEAKAGE/);
  });

  it("flags a control trial that reached a tool at all", () => {
    const runDir = tempRun();
    const client = makeFakeClient({
      ...PROFILE,
      calls: (req) =>
        req.arm === "control" ? [{ tool: "search_text", isError: true, blocked: true }] : [],
    });
    runTrials({ runDir, config: config(), tasks: TASKS, client, log: () => {} });
    const s = summarize(loadRecords(runDir), config(), TASKS);
    expect(s.leakage.controlToolAttempts).toHaveLength(6);
    expect(s.leakage.flagged).toBe(true);
  });

  it("marks a partial run incomplete and compares only tasks both arms finished", () => {
    const runDir = tempRun();
    runTrials({
      runDir,
      config: config(),
      tasks: TASKS,
      client: makeFakeClient(PROFILE),
      maxNewTrials: 4,
      log: () => {},
    });
    const s = summarize(loadRecords(runDir), config(), TASKS);
    expect(s.complete).toBe(false);
    expect(s.contrasts.find((c) => c.primary)?.n).toBe(1);
    expect(existsSync(join(runDir, "run-config.json"))).toBe(true);
    writeFileSync(join(runDir, "summary.md"), renderTable(s));
    expect(renderTable(s)).toMatch(/INCOMPLETE/);
  });
});
