import { type LinuxMemory, memoryPressureWarnings } from "../util/linux-memory";
import type { Check } from "./types";

export function memoryPressureCheck(sample: LinuxMemory): Check {
  return {
    id: "runtime.memory-pressure",
    category: "runtime",
    run: () => {
      const c = sample.cgroup;
      if (!c)
        return {
          status: "ok",
          summary: "cgroup v2 memory data unavailable in this process; no limit assessment",
        };
      const warnings = memoryPressureWarnings(sample);
      const peak = c.peak;
      const underPeak =
        typeof c.high === "number" &&
        (c.current > c.high ||
          (peak !== undefined && peak > c.high) ||
          (sample.peakRssBytes !== undefined && sample.peakRssBytes > c.high));
      return {
        status: underPeak ? "fail" : warnings.length ? "warning" : "ok",
        summary: underPeak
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
        },
        ...(warnings.length ? { issues: warnings } : {}),
        ...(underPeak
          ? {
              remediation:
                "Inspect the service cgroup's observed peak and set memory.high above its working set with host headroom.",
            }
          : {}),
      };
    },
  };
}
