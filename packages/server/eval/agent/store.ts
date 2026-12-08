// The run directory: the run's identity, one file per finished trial, a marker per started trial.
// A trial is written once, atomically, and never rewritten, so a stopped run resumes from the files.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Arm } from "./arms";
import type { AgentClient, ToolCall } from "./client";
import type { RunConfig, TrialKey } from "./config";
import type { TokenUsage } from "./pricing";

export interface TrialRecord extends TrialKey {
  id: string;
  arm: Arm;
  client: AgentClient["kind"];
  pass: boolean;
  detail: string;
  finalText: string;
  usageByModel: Record<string, TokenUsage>;
  billableTokens: number;
  computedUsd: number;
  reportedUsd?: number;
  /** What the trial counted against the cap. */
  chargedUsd: number;
  costKnown: boolean;
  unpricedModels: string[];
  /** The trial cost more than its ceiling. */
  overCeiling: boolean;
  advertisedTools: string[];
  toolCalls: ToolCall[];
  armViolation?: string;
  turns: number;
  timedOut: boolean;
  exit: number | null;
  wallMs: number;
  finishedAt: string;
}

/** What a run directory was started as. A resume must match all three. */
export interface RunIdentity {
  config: RunConfig;
  tasksSha256: string;
  client: AgentClient["kind"];
}

export const trialId = (k: TrialKey): string => `${k.taskId}__${k.arm}__r${k.rep}`;

const trialsDir = (runDir: string): string => join(runDir, "trials");
const startedDir = (runDir: string): string => join(runDir, "started");
const lostFile = (runDir: string): string => join(runDir, "lost-attempts.jsonl");

/** Write the run's identity before any trial, or check that a resumed directory has the same one. */
export function initRunDir(runDir: string, identity: RunIdentity): void {
  mkdirSync(trialsDir(runDir), { recursive: true });
  mkdirSync(startedDir(runDir), { recursive: true });
  const file = join(runDir, "run-config.json");
  if (!existsSync(file)) {
    const body = { ...identity, createdAt: new Date().toISOString() };
    writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
    return;
  }
  const saved = JSON.parse(readFileSync(file, "utf8")) as RunIdentity;
  for (const key of ["config", "tasksSha256", "client"] as const) {
    if (!isDeepStrictEqual(saved[key], identity[key]))
      throw new Error(
        `${runDir} belongs to a different run (its ${key} differs): use a new --run-dir`,
      );
  }
}

export function loadRecords(runDir: string): TrialRecord[] {
  if (!existsSync(trialsDir(runDir))) return [];
  return readdirSync(trialsDir(runDir))
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(trialsDir(runDir), f), "utf8")) as TrialRecord);
}

/** Mark a trial started. The marker outlives a crash, which is how a paid, unrecorded trial is seen. */
export function markStarted(runDir: string, id: string): void {
  writeFileSync(join(startedDir(runDir), `${id}.json`), `${new Date().toISOString()}\n`);
}

export function writeRecord(runDir: string, record: TrialRecord): void {
  const final = join(trialsDir(runDir), `${record.id}.json`);
  const tmp = join(runDir, `${record.id}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(tmp, final);
  rmSync(join(startedDir(runDir), `${record.id}.json`), { force: true });
}

/** Ids of trials that started and never wrote a record. */
export function pendingTrials(runDir: string): string[] {
  if (!existsSync(startedDir(runDir))) return [];
  return readdirSync(startedDir(runDir))
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .sort();
}

/** Move every pending trial to the lost-attempt ledger at `chargeUsd` each (its real cost is
 *  unknown, so the full ceiling), and clear its marker so the trial can run again. */
export function settleLostAttempts(runDir: string, chargeUsd: number): number {
  const pending = pendingTrials(runDir);
  for (const id of pending) {
    appendFileSync(lostFile(runDir), `${JSON.stringify({ id, chargedUsd: chargeUsd })}\n`);
    rmSync(join(startedDir(runDir), `${id}.json`), { force: true });
  }
  return pending.length;
}

export function lostUsd(runDir: string): number {
  if (!existsSync(lostFile(runDir))) return 0;
  return readFileSync(lostFile(runDir), "utf8")
    .split("\n")
    .filter(Boolean)
    .reduce((n, l) => n + (JSON.parse(l) as { chargedUsd: number }).chargedUsd, 0);
}

/** Everything the run directory has cost so far: recorded trials plus lost attempts. */
export function spentUsd(runDir: string): number {
  return loadRecords(runDir).reduce((n, r) => n + r.chargedUsd, 0) + lostUsd(runDir);
}
