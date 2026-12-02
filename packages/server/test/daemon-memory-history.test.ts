import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { memoryPressureCheck } from "../src/doctor/memory-pressure";
import {
  readPriorMemoryPeak,
  recordMemoryPeak,
  startMemoryHistory,
} from "../src/util/daemon-memory-history";

const scope = "a".repeat(64);
const first = "1".repeat(32);
const second = "2".repeat(32);
const third = "3".repeat(32);
const dirs: string[] = [];

function directory(): string {
  const dir = mkdtempSync(join(tmpdir(), "daemon-memory-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("daemon memory history", () => {
  it("has no cleanup handle without an explicit service configuration", () => {
    expect(startMemoryHistory(directory(), undefined, () => true)).toBeUndefined();
  });

  it("keeps the greatest sampled process peak in an invocation, separate from the prior one", () => {
    const dir = directory();
    recordMemoryPeak(dir, scope, first, 400, 10);
    recordMemoryPeak(dir, scope, first, 300, 20);
    expect(readPriorMemoryPeak(dir, scope, first)).toBeUndefined();
    expect(readPriorMemoryPeak(dir, scope, second)).toEqual({ peakRssBytes: 400, sampledAt: 20 });
    recordMemoryPeak(dir, scope, second, 200, 30);
    recordMemoryPeak(dir, scope, second, 250, 40);
    expect(readPriorMemoryPeak(dir, scope, second)).toEqual({ peakRssBytes: 400, sampledAt: 20 });
    expect(readPriorMemoryPeak(dir, scope, third)).toEqual({ peakRssBytes: 250, sampledAt: 40 });
  });

  it("does not reuse another service's peak or fabricate an absent peak", () => {
    const dir = directory();
    expect(readPriorMemoryPeak(dir, scope, first)).toBeUndefined();
    recordMemoryPeak(dir, scope, first, 400, 10);
    expect(readPriorMemoryPeak(dir, "b".repeat(64), second)).toBeUndefined();
    recordMemoryPeak(dir, "b".repeat(64), second, 200, 20);
    expect(readPriorMemoryPeak(dir, scope, third)).toBeUndefined();
  });

  it("fails doctor on a matching prior process peak independently of the kernel lifetime peak", async () => {
    const check = memoryPressureCheck(
      { cgroup: { identity: "/unit.service", current: 100, high: 300, peak: 200, events: {} } },
      { peakRssBytes: 400, sampledAt: 10 },
    );
    const result = await check.run({ serverVersion: "test" });
    expect(result.status).toBe("fail");
    expect(result.details?.priorDaemonPeakRssBytes).toBe("400");
    expect(result.details?.peakBytes).toBe("200");
  });

  it.each(["not JSON", "null", "x".repeat(4097)])(
    "reports unreadable history as absent",
    (data) => {
      const dir = directory();
      writeFileSync(join(dir, "daemon-memory-history.json"), data);
      expect(readPriorMemoryPeak(dir, scope, second)).toBeUndefined();
      recordMemoryPeak(dir, scope, second, 200, 20);
      expect(readPriorMemoryPeak(dir, scope, third)).toEqual({ peakRssBytes: 200, sampledAt: 20 });
    },
  );

  it("leaves an absent prior peak explicitly unavailable", async () => {
    const result = await memoryPressureCheck({
      cgroup: { identity: "/unit.service", current: 100, high: 300, events: {} },
    }).run({ serverVersion: "test" });
    expect(result.status).toBe("ok");
    expect(result.details?.priorDaemonPeakRssBytes).toBe("unavailable");
  });
});
