import { readFileSync } from "node:fs";
import { posix } from "node:path";

type ReadText = (path: string) => string | undefined;
export const MEMORY_EVENT_KINDS = ["high", "max", "oom", "oom_kill"] as const;
type EventKind = (typeof MEMORY_EVENT_KINDS)[number];

export interface CgroupMemory {
  // Internal identity for comparing consecutive samples; never included in the public payload.
  identity: string;
  current: number;
  high?: number | null;
  max?: number | null;
  peak?: number;
  swap?: number;
  swapMax?: number | null;
  events: Partial<Record<EventKind, number>>;
  pressureSomeAvg10?: number;
}

export interface LinuxMemory {
  swapBytes?: number;
  peakRssBytes?: number;
  cgroup?: CgroupMemory;
}

const readText: ReadText = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

function natural(value: string | undefined): number | undefined {
  const text = value?.trim();
  if (!text || !/^\d+$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : undefined;
}

function limit(value: string | undefined): number | null | undefined {
  return value?.trim() === "max" ? null : natural(value);
}

function procBytes(status: string, key: "VmSwap" | "VmHWM"): number | undefined {
  const line = status.split("\n").find((s) => s.startsWith(`${key}:`));
  const value = line?.slice(key.length + 1).trim();
  const kb = natural(
    value?.endsWith(" kB") || value?.endsWith("\tkB") ? value.slice(0, -2) : value,
  );
  return kb === undefined ? undefined : kb * 1024;
}

function unescapeMountPath(path: string): string {
  return path.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

function cgroupDirectory(read: ReadText): string | undefined {
  // Unified cgroup membership has hierarchy ID 0 and an empty controller field.
  const group = read("/proc/self/cgroup")
    ?.split("\n")
    .map((line) => line.split(":"))
    .find(([hierarchy, controllers]) => hierarchy === "0" && controllers === "")
    ?.slice(2)
    .join(":");
  if (!group?.startsWith("/") || group.split("/").includes("..")) return undefined;
  for (const line of read("/proc/self/mountinfo")?.split("\n") ?? []) {
    const [before, after] = line.split(" - ");
    if (!after?.startsWith("cgroup2 ")) continue;
    const fields = before?.split(" ");
    if (!fields?.[3] || !fields[4]) continue;
    const root = unescapeMountPath(fields[3]);
    const mount = unescapeMountPath(fields[4]);
    const relative = posix.relative(root, group);
    if (relative === ".." || relative.startsWith("../")) {
      // A cgroup namespace may show its own mounted root as "/".
      if (group === "/") return mount;
      continue;
    }
    return posix.join(mount, relative);
  }
  return undefined;
}

function readCgroup(read: ReadText): CgroupMemory | undefined {
  const dir = cgroupDirectory(read);
  if (!dir) return undefined;
  const file = (name: string) => read(posix.join(dir, name));
  const current = natural(file("memory.current"));
  if (current === undefined) return undefined;
  const events: CgroupMemory["events"] = {};
  for (const line of file("memory.events")?.split("\n") ?? []) {
    const [key, value] = line.trim().split(/\s+/);
    const n = natural(value);
    if (n !== undefined && MEMORY_EVENT_KINDS.includes(key as EventKind))
      events[key as EventKind] = n;
  }
  const some = file("memory.pressure")
    ?.split("\n")
    .find((s) => s.startsWith("some "));
  const avg = some?.match(/\bavg10=(\d+(?:\.\d+)?)\b/)?.[1];
  const pressure = avg === undefined ? undefined : Number(avg);
  return {
    identity: dir,
    current,
    high: limit(file("memory.high")),
    max: limit(file("memory.max")),
    peak: natural(file("memory.peak")),
    swap: natural(file("memory.swap.current")),
    swapMax: limit(file("memory.swap.max")),
    events,
    pressureSomeAvg10: pressure !== undefined && Number.isFinite(pressure) ? pressure : undefined,
  };
}

export function readLinuxMemory(
  read: ReadText = readText,
  platform = process.platform,
): LinuxMemory {
  if (platform !== "linux") return {};
  const status = read("/proc/self/status") ?? "";
  const swapBytes = procBytes(status, "VmSwap");
  const peakRssBytes = procBytes(status, "VmHWM");
  const cgroup = readCgroup(read);
  return {
    ...(swapBytes !== undefined ? { swapBytes } : {}),
    ...(peakRssBytes !== undefined ? { peakRssBytes } : {}),
    ...(cgroup ? { cgroup } : {}),
  };
}

export function memoryPressureWarnings(
  sample: LinuxMemory,
  previous?: LinuxMemory,
  elapsedMs?: number,
): string[] {
  const c = sample.cgroup;
  if (!c) return [];
  const warnings: string[] = [];
  const highEvents = c.events.high;
  const prior = previous?.cgroup?.identity === c.identity ? previous.cgroup.events.high : undefined;
  if (highEvents !== undefined && highEvents > 0) {
    if (prior === undefined || prior > highEvents || elapsedMs === undefined) {
      warnings.push(`memory.high throttling: ${highEvents} cumulative events in this cgroup`);
    } else if (highEvents > prior) {
      warnings.push(
        `memory.high throttling: events.high grew by ${highEvents - prior} in the last ${Math.round(elapsedMs / 1000)} s`,
      );
    }
  }
  if (typeof c.high === "number" && c.current >= c.high * 0.9) {
    warnings.push("memory.current is within 10% of or above memory.high");
  }
  return warnings;
}
