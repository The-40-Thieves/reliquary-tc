// A marked runtime (RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT=1) boots only from a config it was
// handed. `serve` with no config path used to reach the first-run fallback first, which can write a
// config file before the marked config check runs. The spawned cases use a throwaway home whose
// Obsidian registry names exactly one vault: the one shape in which the fallback writes.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createIsolatedHome } from "../scripts/lib/isolated-home.mjs";
import { registryCandidates } from "../src/capability/locate";
import { assertManagedReviewExplicitConfig } from "../src/cli/managed-review-cli";
import { type CliRun, runBunSync } from "./spawn-cli";
import { stallTimeout } from "./stall-timeouts";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");
const REFUSAL = "managed review deployment: needs an explicit config";
// biome-ignore lint/suspicious/noTemplateCurlyInString: literal MCPB placeholder text under test.
const MCPB_PLACEHOLDER = "${user_config.config_path}";

interface FirstRunHome {
  stateDir: string;
  configPath: string;
  serve: (extraEnv: Record<string, string>) => CliRun;
  cleanup: () => void;
}

/** A throwaway home with a one-vault Obsidian registry, and a `serve` with no arguments in it. */
function firstRunHome(prefix: string): FirstRunHome {
  const iso = createIsolatedHome(prefix);
  const vault = join(iso.root, "vault");
  mkdirSync(vault);
  const registry = registryCandidates(process.platform, iso.env, iso.home)[0];
  if (registry === undefined) throw new Error(`no registry candidate for ${process.platform}`);
  mkdirSync(dirname(registry), { recursive: true });
  writeFileSync(registry, JSON.stringify({ vaults: { main: { path: vault, open: true } } }));
  const stateDir = join(iso.home, ".reliquary-tc");
  const serve = (extraEnv: Record<string, string>): CliRun =>
    runBunSync(["src/cli.ts"], {
      cwd: PACKAGE_ROOT,
      timeoutMs: 30_000,
      // Empty values: neither variable may leak in from the machine running the tests.
      env: { ...iso.env, RELIQUARY_TC_CONFIG: "", RELIQUARY_TC_NO_AUTO_SETUP: "", ...extraEnv },
    });
  return { stateDir, configPath: join(stateDir, "config.json"), serve, cleanup: iso.cleanup };
}

describe("assertManagedReviewExplicitConfig", () => {
  it.each([undefined, "", MCPB_PLACEHOLDER])(
    "refuses a marked serve whose config input is %j and whose environment names none",
    (input) => {
      expect(() => assertManagedReviewExplicitConfig(input, {}, "1")).toThrow(REFUSAL);
      expect(() =>
        assertManagedReviewExplicitConfig(input, { RELIQUARY_TC_CONFIG: "" }, "1"),
      ).toThrow(REFUSAL);
    },
  );

  it("accepts a marked serve that names its config by argument or by environment", () => {
    expect(() => assertManagedReviewExplicitConfig("/config/c.json", {}, "1")).not.toThrow();
    expect(() =>
      assertManagedReviewExplicitConfig(undefined, { RELIQUARY_TC_CONFIG: "/config/c.json" }, "1"),
    ).not.toThrow();
  });

  it.each([undefined, ""])("never refuses an unmarked serve (marker %j)", (mode) => {
    expect(() => assertManagedReviewExplicitConfig(undefined, {}, mode)).not.toThrow();
  });
});

describe("serve with no config path, at the actual CLI entry", () => {
  it("refuses in a marked runtime and writes nothing", {
    timeout: stallTimeout(60_000),
  }, () => {
    const home = firstRunHome("managed-review-first-run-");
    try {
      const run = home.serve({ RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT: "1" });
      expect(run.stderr).toContain(REFUSAL);
      expect(run.stderr).not.toContain("auto-wrote");
      expect(run.code).toBe(1);
      expect(existsSync(home.stateDir)).toBe(false);
    } finally {
      home.cleanup();
    }
  });

  it("still runs the first-run fallback in an unmarked runtime", {
    timeout: stallTimeout(60_000),
  }, () => {
    const home = firstRunHome("unmarked-first-run-");
    try {
      const run = home.serve({});
      expect(run.stderr).toContain("auto-wrote");
      expect(run.stderr).not.toContain(REFUSAL);
      const written = JSON.parse(readFileSync(home.configPath, "utf8"));
      expect(written.setupOrigin).toBe("first-run-fallback");
    } finally {
      home.cleanup();
    }
  });
});
