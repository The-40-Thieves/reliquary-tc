import { Registry } from "@prometheus-io/client";
import { describe, expect, it } from "vitest";
import { memoryPressureCheck } from "../src/doctor/memory-pressure";
import type { CallerContext } from "../src/mcp/registry";
import { registerCgroupMemoryMetrics } from "../src/metrics/cgroup-memory";
import { createHealthTool } from "../src/tools/admin/health";
import { createMemoryPressureView } from "../src/tools/admin/memory-pressure";
import { memoryPressureWarnings, readLinuxMemory } from "../src/util/linux-memory";

const MIB = 1024 * 1024;

function fixture(highEvents = 5) {
  const mount = "/sys/fs/cgroup";
  const dir = `${mount}/service`;
  const files: Record<string, string> = {
    "/proc/self/status": "VmHWM:\t1310720 kB\nVmSwap:\t204800 kB\n",
    "/proc/self/cgroup": "0::/unit/service\n",
    "/proc/self/mountinfo": "41 20 0:27 /unit /sys/fs/cgroup rw - cgroup2 cgroup rw\n",
    [`${dir}/memory.current`]: String(950 * MIB),
    [`${dir}/memory.high`]: String(1000 * MIB),
    [`${dir}/memory.max`]: "max\n",
    [`${dir}/memory.peak`]: String(1300 * MIB),
    [`${dir}/memory.swap.current`]: String(200 * MIB),
    [`${dir}/memory.swap.max`]: String(256 * MIB),
    [`${dir}/memory.events`]: `low 0\nhigh ${highEvents}\nmax 2\noom 1\noom_kill 0\n`,
    [`${dir}/memory.pressure`]:
      "some avg10=1.20 avg60=0.50 avg300=0.10 total=10\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n",
  };
  return (path: string) => files[path];
}

describe("Linux memory diagnostics", () => {
  it("reads swap, peak, cgroup v2 limits, events and pressure from the current scope", () => {
    const result = readLinuxMemory(fixture(), "linux");
    expect(result).toMatchObject({
      swapBytes: 200 * MIB,
      peakRssBytes: 1280 * MIB,
      cgroup: {
        current: 950 * MIB,
        high: 1000 * MIB,
        max: null,
        peak: 1300 * MIB,
        swap: 200 * MIB,
        swapMax: 256 * MIB,
        events: { high: 5, max: 2, oom: 1, oom_kill: 0 },
        pressureSomeAvg10: 1.2,
      },
    });
  });

  it("reports historical throttling at first read and a timed delta on later reads", () => {
    const first = readLinuxMemory(fixture(), "linux");
    const next = readLinuxMemory(fixture(9), "linux");
    expect(memoryPressureWarnings(first)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("5 cumulative"),
        expect.stringContaining("within 10%"),
      ]),
    );
    expect(memoryPressureWarnings(next, first, 60_000)).toEqual(
      expect.arrayContaining([expect.stringContaining("grew by 4 in the last 60 s")]),
    );
  });

  it("does not invent zero swap or unlimited limits for unsupported or unreadable files", () => {
    expect(readLinuxMemory(fixture(), "win32")).toEqual({});
    expect(readLinuxMemory(() => undefined, "linux")).toEqual({});
  });

  it("reports swap-inclusive budget without pretending to know a live child's swap", () => {
    const read = () => readLinuxMemory(fixture(), "linux");
    const view = createMemoryPressureView(read);
    expect(view(700 * MIB, 850)).toMatchObject({
      swap_mb: 200,
      footprint_mb: 900,
      over_budget_with_swap: true,
    });
    expect(
      view(700 * MIB, 1200, {
        state: "ready",
        pid: 1,
        restarts: 0,
        recycles: 0,
        rssBytes: 100 * MIB,
      }),
    ).toMatchObject({ over_budget_with_swap: null });
  });

  it("gates Linux samples with the same health memory permission and parses the result schema", async () => {
    let reads = 0;
    const health = createHealthTool({
      version: "test",
      vaults: [],
      startedAt: 0,
      nativeLoaded: false,
      vecEnabled: false,
      readLinuxMemory: () => {
        reads++;
        return readLinuxMemory(fixture(), "linux");
      },
    });
    const admin = { authenticated: true } as CallerContext;
    expect(await health.handler({}, { ...admin, vaultBound: true })).not.toHaveProperty("memory");
    expect(reads).toBe(0);
    const result = await health.handler({}, admin);
    expect(health.outputSchema?.parse(result)).toMatchObject({
      memory: { swap_mb: 200, cgroup: { current_mb: 950, max_mb: null, events: { high: 5 } } },
    });
    expect(reads).toBe(1);
  });

  it("scrapes kernel counters as cumulative and omits unlimited and unavailable values", async () => {
    const registry = new Registry();
    registerCgroupMemoryMetrics([registry], () => readLinuxMemory(fixture(), "linux"));
    const result = await registry.metrics();
    expect(result).toContain('reliquary_tc_cgroup_memory_events_total{event="high"} 5');
    expect(result).toContain('reliquary_tc_cgroup_memory_pressure_percent{kind="some_avg10"} 1.2');
    expect(result).not.toContain('memory_bytes{kind="max"}');
    expect(await registry.metrics()).toBe(result);
  });

  it("doctor identifies a limit below the recorded cgroup peak without claiming daemon history", async () => {
    const check = memoryPressureCheck(readLinuxMemory(fixture(), "linux"));
    const result = await check.run({ serverVersion: "test" });
    expect(result.status).toBe("fail");
    expect(result.details?.observed).toContain("doctor's own cgroup");
  });
});
