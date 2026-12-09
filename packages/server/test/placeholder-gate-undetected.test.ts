// An index pass that is asked to skip online-only cloud files, on a host that cannot tell them
// apart, says so on stderr: once per process, and only where such files exist (macOS, Windows).
// The host state is passed in here; production uses the process's own.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPlaceholderGate,
  type PlaceholderHost,
} from "../src/search/indexing/placeholder-gate";
import type { IndexStats, IndexVaultArgs } from "../src/search/indexing/types";

const NOT_DETECTED = "are not detected";

function stderrLines(): { lines: () => string[]; restore: () => void } {
  const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  return {
    lines: () => spy.mock.calls.map((c) => String(c.at(0))).filter((l) => l.includes(NOT_DETECTED)),
    restore: () => spy.mockRestore(),
  };
}

const host = (over: Partial<PlaceholderHost> = {}): PlaceholderHost => ({
  detection: false,
  platform: "darwin",
  warned: false,
  ...over,
});

type GateArgs = Parameters<typeof createPlaceholderGate>[0];
const gateArgs = (over: Partial<GateArgs> = {}): GateArgs => ({
  db: {} as IndexVaultArgs["db"],
  vaultId: "main",
  root: "/vault",
  ...over,
});
const newStats = () => ({}) as IndexStats;

let capture: ReturnType<typeof stderrLines> | undefined;
afterEach(() => {
  capture?.restore();
  capture = undefined;
});

describe("placeholder gate: detection unavailable", () => {
  it("a skip-mode pass says once that online-only files will be read and downloaded", () => {
    capture = stderrLines();
    const h = host();
    createPlaceholderGate(gateArgs(), newStats(), h);
    createPlaceholderGate(gateArgs({ cloudPlaceholders: "skip" }), newStats(), h);
    const lines = capture.lines();
    expect(lines).toHaveLength(1);
    expect(lines.at(0)).toMatch(/^\[index\] /);
    expect(lines.at(0)).toContain("downloads them");
    expect(lines.at(0)?.endsWith("\n")).toBe(true);
    expect(h.warned).toBe(true);
  });

  it("warns on Windows as on macOS", () => {
    capture = stderrLines();
    createPlaceholderGate(gateArgs(), newStats(), host({ platform: "win32" }));
    expect(capture.lines()).toHaveLength(1);
  });

  it("says nothing when the compiled module answers", () => {
    capture = stderrLines();
    const h = host({ detection: true });
    createPlaceholderGate(gateArgs(), newStats(), h);
    expect(capture.lines()).toEqual([]);
    expect(h.warned).toBe(false);
  });

  it("says nothing on a platform that has no online-only file state", () => {
    capture = stderrLines();
    createPlaceholderGate(gateArgs(), newStats(), host({ platform: "linux" }));
    expect(capture.lines()).toEqual([]);
  });

  it('says nothing when indexing.cloudPlaceholders is "download": no skip was asked for', () => {
    capture = stderrLines();
    createPlaceholderGate(gateArgs({ cloudPlaceholders: "download" }), newStats(), host());
    expect(capture.lines()).toEqual([]);
  });

  it("says nothing when a test supplies its own metadata call", () => {
    capture = stderrLines();
    createPlaceholderGate(
      gateArgs({ detectPlaceholders: (abs) => abs.map(() => false) }),
      newStats(),
      host(),
    );
    expect(capture.lines()).toEqual([]);
  });
});
