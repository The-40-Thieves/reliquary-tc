// The run loop. One rule decides whether the next trial may start:
//
//   spent + maxTrialUsd + overshootReserveUsd <= capUsd
//
// `spent` is everything the run directory has cost across every invocation, so the cap survives a
// resume. A trial that started and left no record is charged its full ceiling.
import { join } from "node:path";
import { armViolation, toolsForArm } from "./arms";
import type { AgentClient, TrialOutcome, TrialRequest } from "./client";
import { maxPossibleCostUsd, planTrials, type RunConfig, type TrialKey } from "./config";
import { billableTokens, chargedUsd, computeCost } from "./pricing";
import {
  acquireRunLock,
  initRunDir,
  loadRecords,
  markStarted,
  settleLostAttempts,
  spentUsd,
  type TrialRecord,
  trialId,
  writeRecord,
} from "./store";
import { type AgentTask, checkAnswer, tasksDigest } from "./tasks";

export interface RunOptions {
  runDir: string;
  config: RunConfig;
  tasks: readonly AgentTask[];
  client: AgentClient;
  /** Stop after this many new trials in this invocation (a pilot). */
  maxNewTrials?: number;
  log: (line: string) => void;
}

export interface RunResult {
  status: "complete" | "cap-reached" | "max-trials" | "aborted";
  ran: number;
  skipped: number;
  spentUsd: number;
  reason?: string;
}

const usd = (n: number): string => n.toFixed(2);

function toRecord(
  key: TrialKey,
  req: TrialRequest,
  out: TrialOutcome,
  client: AgentClient,
  wallMs: number,
): TrialRecord {
  const cost = computeCost(out.usageByModel);
  const charged = chargedUsd({
    computedUsd: cost.usd,
    reportedUsd: out.reportedCostUsd,
    ceilingUsd: req.maxTrialUsd,
    costKnown: out.costKnown,
  });
  const check = checkAnswer(req.task, out.finalText);
  return {
    ...key,
    id: trialId(key),
    client: client.kind,
    pass: check.pass,
    detail: check.detail,
    finalText: out.finalText,
    usageByModel: out.usageByModel,
    billableTokens: Object.values(out.usageByModel).reduce((n, u) => n + billableTokens(u), 0),
    computedUsd: cost.usd,
    reportedUsd: out.reportedCostUsd,
    chargedUsd: charged,
    costKnown: out.costKnown,
    unpricedModels: cost.unpriced,
    overCeiling: charged > req.maxTrialUsd,
    advertisedTools: out.advertisedTools,
    toolCalls: out.toolCalls,
    armViolation: armViolation(key.arm, req.tools, out.advertisedTools),
    turns: out.turns,
    timedOut: out.timedOut,
    exit: out.exit,
    wallMs,
    finishedAt: new Date().toISOString(),
  };
}

function runOne(opts: RunOptions, key: TrialKey, task: AgentTask): TrialRecord | string {
  const { config, runDir, client } = opts;
  const id = trialId(key);
  const req: TrialRequest = {
    task,
    arm: key.arm,
    rep: key.rep,
    tools: toolsForArm(key.arm, config.sharedTools),
    model: config.model,
    maxTrialUsd: config.maxTrialUsd,
    timeoutMs: config.timeoutS * 1000,
    trialDir: join(runDir, "work", id),
  };
  markStarted(runDir, id);
  const t0 = Date.now();
  const out = client.runTrial(req);
  // No result and no timeout: the client itself failed (bad model id, auth, crash). That is not a
  // trial outcome, so nothing is recorded; the started marker stays and a resume charges it.
  if (!out.costKnown && !out.timedOut)
    return `${id}: the client produced no result (exit ${out.exit}); see ${req.trialDir}`;
  const record = toRecord(key, req, out, client, Date.now() - t0);
  writeRecord(runDir, record);
  return record;
}

/** Say what the run is about to do and what it can cost, before the first request. */
function preflight(opts: RunOptions, remaining: number, spent: number, lost: number): void {
  const { config, client, log } = opts;
  log(
    client.kind === "live"
      ? "LIVE RUN: each trial is a paid request to the model provider."
      : "DRY RUN: fake client, nothing leaves this process and nothing is spent.",
  );
  log(`model ${config.model}; arms ${config.arms.join(", ")}`);
  const { metric, arm, baseline } = config.primaryContrast;
  log(`primary contrast: ${arm} vs ${baseline} on ${metric}`);
  if (lost > 0)
    log(
      `${lost} trial(s) started earlier and left no record: charged ${usd(config.maxTrialUsd)} USD each`,
    );
  log(
    `${remaining} trials to run; spent so far ${usd(spent)} USD; cap ${usd(config.capUsd)} USD; ` +
      `per-trial ceiling ${usd(config.maxTrialUsd)} USD; overshoot reserve ${usd(config.overshootReserveUsd)} USD`,
  );
  log(`maximum possible cost: ${usd(maxPossibleCostUsd(config, remaining, spent))} USD`);
}

/** A recorded trial that ran with the wrong tool list makes the whole run invalid: the arms no
 *  longer differ only in their tools. Such a directory is never resumed. */
function invalidRun(runDir: string, records: readonly TrialRecord[]): RunResult | undefined {
  const bad = records.filter((r) => r.armViolation !== undefined).map((r) => r.id);
  if (bad.length === 0) return undefined;
  return {
    status: "aborted",
    ran: 0,
    skipped: records.length,
    spentUsd: spentUsd(runDir),
    reason: `${bad.join(", ")} ran with the wrong tool list, so this run is invalid: start again in a new --run-dir`,
  };
}

/** Run the remaining trials of a run directory. One invocation at a time: the directory is locked
 *  for the whole call (see acquireRunLock for what a lock left by a crash needs). */
export function runTrials(opts: RunOptions): RunResult {
  const release = acquireRunLock(opts.runDir);
  try {
    return runLocked(opts);
  } finally {
    release();
  }
}

function runLocked(opts: RunOptions): RunResult {
  const { runDir, config, tasks, client, log } = opts;
  initRunDir(runDir, {
    config,
    tasksSha256: tasksDigest(tasks),
    client: client.kind,
    serverConfigSha256: client.fingerprint,
  });
  const lost = settleLostAttempts(runDir, config.maxTrialUsd);
  const records = loadRecords(runDir);
  const invalid = invalidRun(runDir, records);
  if (invalid !== undefined) {
    log(`STOP: ${invalid.reason}`);
    return invalid;
  }
  const done = new Set(records.map((r) => r.id));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const todo = planTrials(config, tasks).filter((k) => !done.has(trialId(k)));
  let spent = spentUsd(runDir);
  const result: RunResult = { status: "complete", ran: 0, skipped: done.size, spentUsd: spent };
  preflight(opts, Math.min(todo.length, opts.maxNewTrials ?? todo.length), spent, lost);
  for (const key of todo) {
    if (opts.maxNewTrials !== undefined && result.ran >= opts.maxNewTrials) {
      result.status = "max-trials";
      break;
    }
    if (spent + config.maxTrialUsd + config.overshootReserveUsd > config.capUsd) {
      result.status = "cap-reached";
      result.reason = `the next trial could take the run past the ${usd(config.capUsd)} USD cap`;
      break;
    }
    const record = runOne(opts, key, byId.get(key.taskId) as AgentTask);
    if (typeof record === "string") {
      result.status = "aborted";
      result.reason = record;
      spent += config.maxTrialUsd;
      break;
    }
    spent += record.chargedUsd;
    result.ran += 1;
    log(
      `${record.id}: ${record.pass ? "PASS" : "FAIL"} calls=${record.toolCalls.length} usd=${record.chargedUsd.toFixed(4)} spent=${usd(spent)}`,
    );
    if (record.armViolation !== undefined) {
      result.status = "aborted";
      result.reason = record.armViolation;
      break;
    }
  }
  result.spentUsd = spent;
  if (result.reason !== undefined) log(`STOP: ${result.reason}`);
  return result;
}
