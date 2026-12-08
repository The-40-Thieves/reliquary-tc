// The run config: everything that defines a run, written into the run directory before the first
// trial. The primary contrast has no default on purpose: it is declared, then the run starts.
import { z } from "zod";
import { ARMS, type Arm } from "./arms";
import type { AgentTask } from "./tasks";

const ArmSchema = z.enum(ARMS);
export const METRICS = ["success", "toolCalls", "tokens"] as const;
export type Metric = (typeof METRICS)[number];

const RunConfigSchema = z
  .object({
    /** Passed to the client as its model, and recorded per trial from the client's own report. */
    model: z.string().min(1),
    arms: z.array(ArmSchema).min(2),
    /** The one comparison the run is powered and read for. Every other contrast is descriptive. */
    primaryContrast: z.object({ metric: z.enum(METRICS), arm: ArmSchema, baseline: ArmSchema }),
    repetitions: z.number().int().min(1).default(1),
    /** Hard cap for the whole run directory, across resumes. */
    capUsd: z.number().positive().default(60),
    /** Ceiling for one trial: the client's own budget limit, and what the cap check reserves. */
    maxTrialUsd: z.number().positive().default(0.25),
    /** Kept free under the cap for the one turn a trial may run past its ceiling. */
    overshootReserveUsd: z.number().min(0).default(1),
    timeoutS: z.number().positive().default(240),
    seed: z.number().int().default(20261208),
    /** Tools given to every retrieval arm on top of its own (never to control). */
    sharedTools: z.array(z.string()).default([]),
    leakage: z
      .object({ maxControlSuccessRate: z.number().min(0).max(1).default(0.1) })
      .default({ maxControlSuccessRate: 0.1 }),
    minTasks: z.number().int().min(1).default(30),
  })
  .strict();
export type RunConfig = z.infer<typeof RunConfigSchema>;

export function parseRunConfig(raw: unknown): RunConfig {
  const parsed = RunConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new Error(`invalid run config: ${issues.join("; ")}`);
  }
  const c = parsed.data;
  if (new Set(c.arms).size !== c.arms.length) throw new Error("invalid run config: duplicate arm");
  if (!c.arms.includes("control"))
    throw new Error("invalid run config: the control arm is required (the leakage check reads it)");
  const { arm, baseline } = c.primaryContrast;
  if (arm === baseline)
    throw new Error("invalid run config: primaryContrast arm and baseline must differ");
  if (!c.arms.includes(arm) || !c.arms.includes(baseline))
    throw new Error("invalid run config: primaryContrast names an arm the run does not include");
  return c;
}

export interface TrialKey {
  taskId: string;
  arm: Arm;
  rep: number;
}

/** Small deterministic string hash (FNV-1a), for the per-task arm rotation. */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** Every task in every arm, one task at a time, so a run stopped early still has whole tasks. The
 *  arm order rotates per task (seeded), so no arm always runs first. */
export function planTrials(config: RunConfig, tasks: readonly AgentTask[]): TrialKey[] {
  const plan: TrialKey[] = [];
  for (let rep = 1; rep <= config.repetitions; rep++) {
    for (const task of tasks) {
      const shift = hash(`${config.seed}:${task.id}:${rep}`) % config.arms.length;
      for (let i = 0; i < config.arms.length; i++) {
        const arm = config.arms[(i + shift) % config.arms.length] as Arm;
        plan.push({ taskId: task.id, arm, rep });
      }
    }
  }
  return plan;
}

/** The most the run directory can have cost once `remaining` more trials have run, under the stop
 *  rule in runner.ts: never above the cap, and below it when the trials cannot add up to it. It
 *  assumes one thing, that a trial runs past its ceiling by no more than the overshoot reserve. */
export function maxPossibleCostUsd(config: RunConfig, remaining: number, spentUsd: number): number {
  const perTrial = config.maxTrialUsd + config.overshootReserveUsd;
  return Math.min(config.capUsd, spentUsd + remaining * perTrial);
}
