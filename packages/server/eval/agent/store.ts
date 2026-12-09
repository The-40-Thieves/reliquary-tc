// The run directory: the run's identity, one file per finished trial, a marker per started trial.
// A trial is written once, atomically, and never rewritten, so a stopped run resumes from the files.

import { randomUUID } from "node:crypto";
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
import { hostname } from "node:os";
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

/** What a run directory was started as. A resume must match every field. */
export interface RunIdentity {
  config: RunConfig;
  tasksSha256: string;
  client: AgentClient["kind"];
  /** Live runs only: the client's fingerprint of the effective server config. */
  serverConfigSha256?: string;
}

/** Code-unit order: the same on every host, unlike a locale comparison. */
export function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export const trialId = (k: TrialKey): string => `${k.taskId}__${k.arm}__r${k.rep}`;

const trialsDir = (runDir: string): string => join(runDir, "trials");
const startedDir = (runDir: string): string => join(runDir, "started");
const lostFile = (runDir: string): string => join(runDir, "lost-attempts.jsonl");
const markerFile = (runDir: string, id: string): string => join(startedDir(runDir), `${id}.json`);

const identityFile = (runDir: string): string => join(runDir, "run-config.json");

/** Throw when the run directory was started with a different value for any of `expected`. */
function assertSameRun(runDir: string, expected: Partial<RunIdentity>): void {
  const saved = JSON.parse(readFileSync(identityFile(runDir), "utf8")) as RunIdentity;
  const differs = Object.entries(expected).find(
    ([key, value]) => !isDeepStrictEqual(new Map(Object.entries(saved)).get(key), value),
  );
  if (differs !== undefined)
    throw new Error(
      `${runDir} belongs to a different run (its ${differs[0]} differs): use a new --run-dir`,
    );
}

/** Write the run's identity before any trial, or check that a resumed directory has the same one. */
export function initRunDir(runDir: string, identity: RunIdentity): void {
  mkdirSync(trialsDir(runDir), { recursive: true });
  mkdirSync(startedDir(runDir), { recursive: true });
  if (existsSync(identityFile(runDir))) {
    assertSameRun(runDir, identity);
    return;
  }
  const body = { ...identity, createdAt: new Date().toISOString() };
  writeFileSync(identityFile(runDir), `${JSON.stringify(body, null, 2)}\n`);
}

/** For a report: the supplied config and task set must be the ones the run was started with. */
export function checkReportIdentity(
  runDir: string,
  expected: Pick<RunIdentity, "config" | "tasksSha256">,
): void {
  if (!existsSync(identityFile(runDir))) throw new Error(`${runDir} holds no run to report on`);
  assertSameRun(runDir, { config: expected.config, tasksSha256: expected.tasksSha256 });
}

interface LockHolder {
  pid: number;
  host: string;
  startedAt: string;
  nonce?: string;
}

function readLock(file: string): LockHolder | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as LockHolder;
  } catch {
    return undefined;
  }
}

/** Take the run directory for this process, or throw naming who holds it. One invocation at a time
 *  may run trials in a directory: two would both pay for the same trial. A lock is never taken
 *  over, because a holder on another host cannot be checked: after a crash, delete run.lock by hand.
 *  Returns the release function; the lock is also released when the process exits. */
export function acquireRunLock(runDir: string): () => void {
  mkdirSync(runDir, { recursive: true });
  const file = join(runDir, "run.lock");
  const mine: LockHolder = {
    pid: process.pid,
    host: hostname(),
    startedAt: new Date().toISOString(),
    nonce: randomUUID(),
  };
  try {
    writeFileSync(file, `${JSON.stringify(mine)}\n`, { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const h = readLock(file);
    const who = h ? `pid ${h.pid} on ${h.host} since ${h.startedAt}` : "an unreadable lock";
    throw new Error(
      `${runDir} is already in use by ${who}. If that process is gone, delete ${file} and run again.`,
    );
  }
  const release = (): void => {
    process.removeListener("exit", release);
    if (readLock(file)?.nonce === mine.nonce) rmSync(file, { force: true });
  };
  process.once("exit", release);
  return release;
}

export function loadRecords(runDir: string): TrialRecord[] {
  if (!existsSync(trialsDir(runDir))) return [];
  return readdirSync(trialsDir(runDir))
    .filter((f) => f.endsWith(".json"))
    .sort(byCodeUnit)
    .map((f) => JSON.parse(readFileSync(join(trialsDir(runDir), f), "utf8")) as TrialRecord);
}

/** Mark a trial started. The marker outlives a crash, which is how a paid, unrecorded trial is seen. */
export function markStarted(runDir: string, id: string): void {
  writeFileSync(markerFile(runDir, id), `${new Date().toISOString()} ${randomUUID()}\n`);
}

export function writeRecord(runDir: string, record: TrialRecord): void {
  const final = join(trialsDir(runDir), `${record.id}.json`);
  const tmp = join(runDir, `${record.id}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`);
  renameSync(tmp, final);
  rmSync(markerFile(runDir, record.id), { force: true });
}

/** Ids of trials that started and never wrote a record. */
export function pendingTrials(runDir: string): string[] {
  if (!existsSync(startedDir(runDir))) return [];
  return readdirSync(startedDir(runDir))
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .sort(byCodeUnit);
}

/** One line of the lost-attempt ledger. `attempt` is the text of the marker it was settled from. */
interface LostAttempt {
  id: string;
  chargedUsd: number;
  attempt?: string;
}

function lostAttempts(runDir: string): LostAttempt[] {
  if (!existsSync(lostFile(runDir))) return [];
  return readFileSync(lostFile(runDir), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as LostAttempt);
}

/** Pending attempts the ledger does not hold yet. A marker whose attempt is already there was
 *  left by a settle that stopped between the ledger line and the marker's removal. */
function unsettled(runDir: string): { id: string; attempt: string }[] {
  const settled = new Set(lostAttempts(runDir).map((l) => l.attempt));
  return pendingTrials(runDir)
    .map((id) => ({ id, attempt: readFileSync(markerFile(runDir, id), "utf8").trim() }))
    .filter((p) => !settled.has(p.attempt));
}

/** Move every pending trial to the lost-attempt ledger at `chargeUsd` each (its real cost is
 *  unknown, so the full ceiling), and clear its marker so the trial can run again. An attempt is
 *  charged once however often this is interrupted. Returns how many attempts it charged. */
export function settleLostAttempts(runDir: string, chargeUsd: number): number {
  const fresh = unsettled(runDir);
  for (const { id, attempt } of fresh)
    appendFileSync(lostFile(runDir), `${JSON.stringify({ id, chargedUsd: chargeUsd, attempt })}\n`);
  for (const id of pendingTrials(runDir)) rmSync(markerFile(runDir, id), { force: true });
  return fresh.length;
}

export function lostUsd(runDir: string): number {
  return lostAttempts(runDir).reduce((n, l) => n + l.chargedUsd, 0);
}

/** What attempts without a record have cost: the settled ledger plus `ceilingUsd` for each trial
 *  still pending. A run that aborts leaves its last attempt pending until the next invocation. */
export function unrecordedUsd(runDir: string, ceilingUsd: number): number {
  return lostUsd(runDir) + unsettled(runDir).length * ceilingUsd;
}

/** Everything the run directory has cost so far: recorded trials plus lost attempts. */
export function spentUsd(runDir: string): number {
  return loadRecords(runDir).reduce((n, r) => n + r.chargedUsd, 0) + lostUsd(runDir);
}
