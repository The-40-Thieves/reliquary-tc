// Turns the trial records of a run into its summary: per-arm outcomes, paired contrasts by task (the
// same permutation test and bootstrap interval the retrieval eval uses), and the control-arm
// leakage check. The primary contrast is the one the run config declared; the rest are descriptive.
import { bootstrapMeanCI, pairedPermutationTest } from "../stats";
import type { Arm } from "./arms";
import { METRICS, type Metric, planTrials, type RunConfig } from "./config";
import type { TokenUsage } from "./pricing";
import { byCodeUnit, type TrialRecord, trialId } from "./store";
import type { AgentTask } from "./tasks";

export interface ArmSummary {
  trials: number;
  successRate: number;
  meanToolCalls: number;
  meanBillableTokens: number;
  chargedUsd: number;
}

export interface Contrast {
  arm: Arm;
  baseline: Arm;
  metric: Metric;
  primary: boolean;
  /** Tasks with at least one finished trial in both arms. */
  n: number;
  /** Mean over tasks of (arm - baseline). */
  meanDelta: number;
  ci: { lo: number; hi: number };
  p: number;
}

export interface Leakage {
  controlTrials: number;
  controlSuccessRate: number;
  threshold: number;
  /** Tasks the control arm answered correctly with no tool: answerable without the vault. */
  leakedTasks: string[];
  /** Control trials that were shown a tool or tried to call one. */
  controlToolAttempts: string[];
  flagged: boolean;
  /** The primary contrast again, without the leaked tasks. */
  primaryExcludingLeaked?: Contrast;
}

export interface Summary {
  client: "fake" | "live" | "mixed" | "none";
  complete: boolean;
  plannedTrials: number;
  finishedTrials: number;
  tasks: number;
  perArm: Record<Arm, ArmSummary>;
  contrasts: Contrast[];
  leakage: Leakage;
  modelUsage: Record<string, TokenUsage>;
  /** Recorded trials plus lostAttemptsUsd: everything the run directory has cost. */
  chargedUsd: number;
  /** Charged for attempts that started and left no record; in no arm's row. */
  lostAttemptsUsd: number;
  overCeilingTrials: string[];
  /** Trials that ran with a tool list other than their arm's. Any entry makes the run invalid. */
  armViolations: string[];
  unpricedModels: string[];
}

const mean = (xs: number[]): number =>
  xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;

const value = (r: TrialRecord, metric: Metric): number => {
  if (metric === "success") return r.pass ? 1 : 0;
  return metric === "toolCalls" ? r.toolCalls.length : r.billableTokens;
};

function armSummary(records: TrialRecord[]): ArmSummary {
  return {
    trials: records.length,
    successRate: mean(records.map((r) => value(r, "success"))),
    meanToolCalls: mean(records.map((r) => value(r, "toolCalls"))),
    meanBillableTokens: mean(records.map((r) => value(r, "tokens"))),
    chargedUsd: records.reduce((n, r) => n + r.chargedUsd, 0),
  };
}

/** Per task, the mean of `metric` over the arm's finished repetitions. */
function byTask(records: TrialRecord[], arm: Arm, metric: Metric): Map<string, number> {
  const groups = new Map<string, number[]>();
  for (const r of records) {
    if (r.arm !== arm) continue;
    groups.set(r.taskId, [...(groups.get(r.taskId) ?? []), value(r, metric)]);
  }
  return new Map([...groups].map(([task, xs]) => [task, mean(xs)]));
}

function contrast(
  records: TrialRecord[],
  c: { arm: Arm; baseline: Arm; metric: Metric },
  primary: boolean,
): Contrast {
  const a = byTask(records, c.arm, c.metric);
  const b = byTask(records, c.baseline, c.metric);
  const deltas = [...a].flatMap(([task, v]) => {
    const base = b.get(task);
    return base === undefined ? [] : [v - base];
  });
  return {
    ...c,
    primary,
    n: deltas.length,
    meanDelta: mean(deltas),
    ci: bootstrapMeanCI(deltas),
    p: pairedPermutationTest(deltas),
  };
}

function allContrasts(records: TrialRecord[], config: RunConfig): Contrast[] {
  const p = config.primaryContrast;
  const out = [contrast(records, p, true)];
  for (const metric of METRICS) {
    for (const arm of config.arms) {
      for (const baseline of config.arms) {
        if (config.arms.indexOf(arm) <= config.arms.indexOf(baseline)) continue;
        if (metric === p.metric && arm === p.arm && baseline === p.baseline) continue;
        if (metric === p.metric && arm === p.baseline && baseline === p.arm) continue;
        out.push(contrast(records, { arm, baseline, metric }, false));
      }
    }
  }
  return out;
}

function leakage(records: TrialRecord[], config: RunConfig): Leakage {
  const control = records.filter((r) => r.arm === "control");
  const leakedTasks = [...new Set(control.filter((r) => r.pass).map((r) => r.taskId))].sort(
    byCodeUnit,
  );
  const attempts = control.filter((r) => r.advertisedTools.length + r.toolCalls.length > 0);
  const rate = mean(control.map((r) => (r.pass ? 1 : 0)));
  const threshold = config.leakage.maxControlSuccessRate;
  const kept = records.filter((r) => !leakedTasks.includes(r.taskId));
  return {
    controlTrials: control.length,
    controlSuccessRate: rate,
    threshold,
    leakedTasks,
    controlToolAttempts: attempts.map((r) => r.id).sort(byCodeUnit),
    flagged: rate > threshold || attempts.length > 0,
    primaryExcludingLeaked:
      leakedTasks.length > 0 ? contrast(kept, config.primaryContrast, true) : undefined,
  };
}

function modelUsage(records: TrialRecord[]): Record<string, TokenUsage> {
  const out = new Map<string, TokenUsage>();
  for (const r of records) {
    for (const [model, u] of Object.entries(r.usageByModel)) {
      const t = out.get(model) ?? { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
      out.set(model, {
        input: t.input + u.input,
        output: t.output + u.output,
        cacheWrite: t.cacheWrite + u.cacheWrite,
        cacheRead: t.cacheRead + u.cacheRead,
      });
    }
  }
  return Object.fromEntries(out);
}

function clientKind(records: TrialRecord[]): Summary["client"] {
  const kinds = new Set(records.map((r) => r.client));
  if (kinds.size === 0) return "none";
  return kinds.size > 1 ? "mixed" : (records[0]?.client ?? "none");
}

export function summarize(
  records: TrialRecord[],
  config: RunConfig,
  tasks: readonly AgentTask[],
  lostAttemptsUsd = 0,
): Summary {
  const planned = new Set(planTrials(config, tasks).map(trialId));
  const mine = records.filter((r) => planned.has(r.id));
  const perArm = Object.fromEntries(
    config.arms.map((arm) => [arm, armSummary(mine.filter((r) => r.arm === arm))]),
  ) as Record<Arm, ArmSummary>;
  return {
    client: clientKind(mine),
    complete: mine.length === planned.size,
    plannedTrials: planned.size,
    finishedTrials: mine.length,
    tasks: tasks.length,
    perArm,
    contrasts: allContrasts(mine, config),
    leakage: leakage(mine, config),
    modelUsage: modelUsage(mine),
    chargedUsd: mine.reduce((n, r) => n + r.chargedUsd, 0) + lostAttemptsUsd,
    lostAttemptsUsd,
    overCeilingTrials: mine.filter((r) => r.overCeiling).map((r) => r.id),
    armViolations: mine.filter((r) => r.armViolation !== undefined).map((r) => r.id),
    unpricedModels: [...new Set(mine.flatMap((r) => r.unpricedModels))].sort(byCodeUnit),
  };
}

const signed = (n: number, digits = 3): string => `${n >= 0 ? "+" : ""}${n.toFixed(digits)}`;

function contrastRow(c: Contrast): string {
  const label = `${c.arm} vs ${c.baseline}${c.primary ? " (primary)" : ""}`;
  const ci = `[${signed(c.ci.lo)}, ${signed(c.ci.hi)}]`;
  return `| ${label} | ${c.metric} | ${c.n} | ${signed(c.meanDelta)} | ${ci} | ${c.p.toFixed(4)} |`;
}

function banners(s: Summary): string[] {
  const out: string[] = [];
  if (s.client === "fake" || s.client === "mixed")
    out.push("**DRY RUN: fake client. Every number below is synthetic and measures nothing.**");
  if (s.armViolations.length > 0)
    out.push(
      `**INVALID: ${s.armViolations.length} trial(s) ran with the wrong tool list. No number below compares the arms.**`,
    );
  if (!s.complete)
    out.push(`**INCOMPLETE: ${s.finishedTrials} of ${s.plannedTrials} planned trials finished.**`);
  if (s.leakage.flagged)
    out.push(
      `**LEAKAGE: the control arm passed ${(s.leakage.controlSuccessRate * 100).toFixed(1)}% of its ` +
        `trials (limit ${(s.leakage.threshold * 100).toFixed(1)}%) and ` +
        `${s.leakage.controlToolAttempts.length} control trial(s) reached a tool.**`,
    );
  return out;
}

/** The results table as markdown. Banners first, so a dry or partial run cannot be misread. */
export function renderTable(s: Summary): string {
  const arms = Object.entries(s.perArm).map(
    ([arm, a]) =>
      `| ${arm} | ${a.trials} | ${(a.successRate * 100).toFixed(1)}% | ${a.meanToolCalls.toFixed(2)} | ` +
      `${a.meanBillableTokens.toFixed(0)} | ${a.chargedUsd.toFixed(2)} |`,
  );
  const leaked = s.leakage.primaryExcludingLeaked;
  return [
    ...banners(s),
    "",
    `Tasks: ${s.tasks}. Cost charged: ${s.chargedUsd.toFixed(2)} USD. Models: ${Object.keys(s.modelUsage).join(", ") || "none"}.`,
    ...(s.lostAttemptsUsd > 0
      ? [
          `The cost includes ${s.lostAttemptsUsd.toFixed(2)} USD for attempts that left no record; the per-arm rows do not.`,
        ]
      : []),
    "",
    "| arm | trials | task success | tool calls (mean) | billable tokens (mean) | USD |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...arms,
    "",
    "Paired by task; 95% bootstrap interval and sign-flip permutation p. Only the row marked",
    "primary was declared before the run; the others are descriptive.",
    "",
    "| contrast | metric | n tasks | mean delta | 95% CI | p |",
    "| --- | --- | ---: | ---: | --- | ---: |",
    ...s.contrasts.map(contrastRow),
    "",
    `Control arm: ${s.leakage.controlTrials} trials, ${s.leakage.leakedTasks.length} task(s) answered without the vault` +
      `${s.leakage.leakedTasks.length > 0 ? ` (${s.leakage.leakedTasks.join(", ")})` : ""}.`,
    ...(leaked ? ["Primary contrast without those tasks:", "", contrastRow(leaked)] : []),
    ...(s.unpricedModels.length > 0
      ? [`Models with no price row, charged at the table maximum: ${s.unpricedModels.join(", ")}.`]
      : []),
    ...(s.overCeilingTrials.length > 0
      ? [`Trials that cost more than their ceiling: ${s.overCeilingTrials.join(", ")}.`]
      : []),
    "",
  ].join("\n");
}
