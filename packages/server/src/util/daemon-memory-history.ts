import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { type LinuxMemory, readLinuxMemory } from "./linux-memory";

const HISTORY_FILE = "daemon-memory-history.json";
const MAX_BYTES = 4096;
const SAMPLE_MS = 30_000;

export interface ObservedMemoryPeak {
  peakRssBytes: number;
  sampledAt: number;
}

interface InvocationPeak extends ObservedMemoryPeak {
  invocation: string;
}

interface History {
  scope: string;
  current: InvocationPeak;
  prior?: ObservedMemoryPeak;
}

function validNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validPeak(value: unknown): value is ObservedMemoryPeak {
  if (!value || typeof value !== "object") return false;
  const peak = value as Partial<ObservedMemoryPeak>;
  return validNumber(peak.peakRssBytes) && validNumber(peak.sampledAt);
}

function validInvocation(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

function validScope(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function readHistory(cacheDir: string): History | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(
      join(cacheDir, HISTORY_FILE),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) return undefined;
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    if (length > MAX_BYTES) return undefined;
    const value = JSON.parse(buffer.toString("utf8", 0, length)) as Partial<History>;
    if (
      !validScope(value.scope) ||
      !validPeak(value.current) ||
      !validInvocation(value.current.invocation) ||
      (value.prior !== undefined && !validPeak(value.prior))
    )
      return undefined;
    return value as History;
  } catch {
    return undefined;
  } finally {
    try {
      if (fd !== undefined) closeSync(fd);
    } catch {}
  }
}

function observed(peak: ObservedMemoryPeak): ObservedMemoryPeak {
  return { peakRssBytes: peak.peakRssBytes, sampledAt: peak.sampledAt };
}

export function readPriorMemoryPeak(
  cacheDir: string,
  scope: string,
  invocation: string,
): ObservedMemoryPeak | undefined {
  const history = readHistory(cacheDir);
  if (history?.scope !== scope || !validInvocation(invocation)) return undefined;
  const prior = history.current.invocation === invocation ? history.prior : history.current;
  return prior && observed(prior);
}

// Only the cache leader calls this. Two slots, never a growing log; an interrupted
// invocation leaves its last successful sample, not an assertion of clean shutdown.
export function recordMemoryPeak(
  cacheDir: string,
  scope: string,
  invocation: string,
  peakRssBytes: number,
  sampledAt: number,
): void {
  if (!validScope(scope) || !validInvocation(invocation) || !validPeak({ peakRssBytes, sampledAt }))
    return;
  const previous = readHistory(cacheDir);
  const sameScope = previous?.scope === scope ? previous : undefined;
  const sameRun = sameScope?.current.invocation === invocation;
  const prior = sameRun ? sameScope.prior : sameScope?.current;
  const history: History = {
    scope,
    current: {
      invocation,
      peakRssBytes: Math.max(peakRssBytes, sameRun ? sameScope.current.peakRssBytes : 0),
      sampledAt,
    },
    ...(prior ? { prior: observed(prior) } : {}),
  };
  const path = join(cacheDir, HISTORY_FILE);
  const staging = `${path}.tmp`;
  try {
    // The reserved staging slot may remain after an unclean exit.
    try {
      unlinkSync(staging);
    } catch {}
    writeFileSync(staging, JSON.stringify(history), { flag: "wx", mode: 0o600 });
    renameSync(staging, path);
  } catch {
    // Diagnostics must not prevent serving or normal shutdown.
  }
}

function serviceScope(configPath: string | undefined, sample: LinuxMemory) {
  const invocation = process.env.INVOCATION_ID;
  const group = sample.cgroup?.identity;
  if (
    process.platform !== "linux" ||
    !configPath ||
    !validInvocation(invocation) ||
    !group?.endsWith(".service")
  )
    return undefined;
  try {
    const scope = createHash("sha256")
      .update(JSON.stringify([hostname(), realpathSync(configPath), group]))
      .digest("hex");
    return { scope, invocation };
  } catch {
    return undefined;
  }
}

export function priorServiceMemoryPeak(
  cacheDir: string,
  configPath: string | undefined,
  sample: LinuxMemory,
): ObservedMemoryPeak | undefined {
  const service = serviceScope(configPath, sample);
  return service && readPriorMemoryPeak(cacheDir, service.scope, service.invocation);
}

export function startMemoryHistory(
  cacheDir: string,
  configPath: string | undefined,
  isLeader: () => boolean,
): (() => void) | undefined {
  if (process.platform !== "linux" || !configPath || !validInvocation(process.env.INVOCATION_ID))
    return undefined;
  const sample = () => {
    if (!isLeader()) return;
    const memory = readLinuxMemory();
    const service = serviceScope(configPath, memory);
    if (service && memory.peakRssBytes !== undefined)
      recordMemoryPeak(
        cacheDir,
        service.scope,
        service.invocation,
        memory.peakRssBytes,
        Date.now(),
      );
  };
  sample();
  const timer = setInterval(sample, SAMPLE_MS);
  timer.unref();
  return () => {
    clearInterval(timer);
    sample();
  };
}
