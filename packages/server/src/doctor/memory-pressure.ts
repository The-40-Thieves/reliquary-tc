import { type ObservedMemoryPeak, priorServiceMemoryPeak } from "../util/daemon-memory-history";
import { type LinuxMemory, memoryPressureWarnings, readLinuxMemory } from "../util/linux-memory";
import type { Check, CheckResult } from "./types";

export function memoryPressureView(cacheDir: string, configPath: string | undefined) {
  const linuxMemory = readLinuxMemory();
  return {
    linuxMemory,
    priorDaemonMemoryPeak: priorServiceMemoryPeak(cacheDir, configPath, linuxMemory),
  };
}

export function memoryPressureCheck(sample: LinuxMemory, prior?: ObservedMemoryPeak): Check {
  return {
    id: "runtime.memory-pressure",
    category: "runtime",
    run: (): CheckResult => {
      const c = sample.cgroup;
      if (!c)
        return {
          status: "ok",
          summary: "cgroup v2 memory data unavailable in this process; no limit assessment",
          details: { priorDaemonPeakRssBytes: "unavailable" },
        };
      const warnings = memoryPressureWarnings(sample);
      const peak = c.peak;
      const underPrior =
        typeof c.high === "number" && prior !== undefined && prior.peakRssBytes > c.high;
      const underPeak =
        typeof c.high === "number" &&
        (c.current > c.high ||
          (peak !== undefined && peak > c.high) ||
          (sample.peakRssBytes !== undefined && sample.peakRssBytes > c.high));
      return {
        status: underPrior || underPeak ? "fail" : warnings.length ? "warning" : "ok",
        summary: underPrior
          ? "memory.high is below this service's previously observed daemon high-water mark; expect throttling"
          : underPeak
            ? "memory.high is below an observed memory high-water mark in this scope; expect throttling"
            : warnings.length
              ? "cgroup memory pressure indicators present"
              : "no observed memory.high pressure indicators",
        details: {
          observed: "doctor's own cgroup, not the running daemon",
          currentBytes: String(c.current),
          highBytes: c.high === null ? "unlimited" : String(c.high ?? "unknown"),
          peakBytes: String(c.peak ?? "unknown"),
          processPeakRssBytes: String(sample.peakRssBytes ?? "unknown"),
          priorDaemonPeakRssBytes: String(prior?.peakRssBytes ?? "unavailable"),
          priorDaemonSampledAt: String(prior?.sampledAt ?? "unavailable"),
        },
        ...(warnings.length ? { issues: warnings } : {}),
        ...(underPrior || underPeak
          ? {
              remediation:
                "Inspect the service cgroup's observed peak and set memory.high above its working set with host headroom.",
            }
          : {}),
      };
    },
  };
}
