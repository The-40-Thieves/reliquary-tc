import { Counter, Gauge, type Registry } from "@prometheus-io/client";
import { MEMORY_EVENT_KINDS, readLinuxMemory } from "../util/linux-memory";

export function registerCgroupMemoryMetrics(registers: Registry[], read = readLinuxMemory): void {
  const bytes = new Gauge({
    name: "reliquary_tc_cgroup_memory_bytes",
    help: "Current cgroup v2 memory usage and finite limits in bytes; missing or unlimited values are absent.",
    labelNames: ["kind"],
    registers: [],
    collect() {
      this.reset();
      const c = read().cgroup;
      if (!c) return;
      for (const kind of ["current", "high", "max", "peak", "swap", "swapMax"] as const) {
        const n = c[kind];
        if (typeof n === "number") this.set({ kind }, n);
      }
    },
  });
  const pressure = new Gauge({
    name: "reliquary_tc_cgroup_memory_pressure_percent",
    help: "Cgroup v2 memory pressure, some avg10 percentage.",
    labelNames: ["kind"],
    registers: [],
    collect() {
      this.reset();
      const pressure = read().cgroup?.pressureSomeAvg10;
      if (pressure !== undefined) this.set({ kind: "some_avg10" }, pressure);
    },
  });
  const events = new Counter({
    name: "reliquary_tc_cgroup_memory_events_total",
    help: "Kernel cgroup v2 cumulative memory events by kind.",
    labelNames: ["event"],
    registers: [],
    collect() {
      this.reset();
      const events = read().cgroup?.events;
      for (const event of MEMORY_EVENT_KINDS) {
        const value = events?.[event];
        if (value !== undefined) this.inc({ event }, value);
      }
    },
  });
  for (const registry of registers) {
    registry.registerMetric(bytes);
    registry.registerMetric(pressure);
    registry.registerMetric(events);
  }
}
