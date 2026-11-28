// Regression: `stubHomedir` must sandbox per-user config roots, not just the home dir. Before this,
// `registryCandidates(process.platform, process.env, home)` still read the real `APPDATA` on Windows
// (and `XDG_CONFIG_HOME` on Linux), so first-run-fallback tests overwrote the developer's real
// Obsidian registry with a temp-vault fixture.
import { resolve, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registryCandidates } from "../src/capability/locate";
import { makeTempDir, rmTemp, stubHomedir } from "./tmp";

let restore: (() => void) | undefined;
let dir: string | undefined;

afterEach(() => {
  restore?.();
  restore = undefined;
  if (dir) rmTemp(dir);
  dir = undefined;
});

describe("stubHomedir — config roots", () => {
  it("points every obsidian.json candidate under the stubbed home", () => {
    const before = registryCandidates(process.platform, process.env, process.env.HOME ?? "");
    dir = makeTempDir("otc-stub-roots-");
    restore = stubHomedir(dir);
    const root = resolve(dir) + sep;
    const after = registryCandidates(process.platform, process.env, dir);
    for (const p of after) expect(resolve(p).startsWith(root)).toBe(true);
    for (const p of before) expect(after).not.toContain(p);
  });

  it("restores APPDATA / XDG_CONFIG_HOME exactly", () => {
    const appData = process.env.APPDATA;
    const xdg = process.env.XDG_CONFIG_HOME;
    dir = makeTempDir("otc-stub-roots-");
    stubHomedir(dir)();
    expect(process.env.APPDATA).toBe(appData);
    expect(process.env.XDG_CONFIG_HOME).toBe(xdg);
  });
});
