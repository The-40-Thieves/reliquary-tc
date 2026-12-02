// GH #1433: process-wide memory, read from process.memoryUsage() at scrape time. The process is one
// thing, so there is no vault label; `kind` is a fixed set, never request-derived.
import { Gauge, type Registry } from "@prometheus-io/client";
import { readLinuxMemory } from "../util/linux-memory";
import { registerCgroupMemoryMetrics } from "./cgroup-memory";

export function registerMemoryMetrics(registers: Registry[]): void {
  registerProcessMemoryGauge(registers);
  registerCgroupMemoryMetrics(registers);
}

export function registerProcessMemoryGauge(registers: Registry[]): Gauge<"kind"> {
  return new Gauge({
    name: "reliquary_tc_process_memory_bytes",
    help: "Process memory in bytes, by kind: rss, heap_used, external, array_buffers, swap (Linux VmSwap), footprint (rss + swap). Swap and footprint are absent when unavailable.",
    labelNames: ["kind"],
    registers,
    collect() {
      this.reset();
      const m = process.memoryUsage();
      this.set({ kind: "rss" }, m.rss);
      this.set({ kind: "heap_used" }, m.heapUsed);
      this.set({ kind: "external" }, m.external);
      this.set({ kind: "array_buffers" }, m.arrayBuffers);
      const swap = readLinuxMemory().swapBytes;
      if (swap !== undefined) {
        this.set({ kind: "swap" }, swap);
        this.set({ kind: "footprint" }, m.rss + swap);
      }
    },
  });
}
