import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createIsolatedHome } from "../scripts/lib/isolated-home.mjs";
import { assertManagedReviewCliCommand } from "../src/cli/managed-review-cli";
import { runBunSync } from "./spawn-cli";
import { stallTimeout } from "./stall-timeouts";

describe("dedicated managed deployment CLI", () => {
  it.each(["serve", "auth", "version", "help", "error"] as const)(
    "permits %s for the dedicated service and its administrator",
    (kind) => {
      expect(() => assertManagedReviewCliCommand(kind, "1")).not.toThrow();
    },
  );

  it.each(["index", "reflect", "memory-import", "rerun", "setup", "git-sync", "doctor"] as const)(
    "excludes independent %s entrypoints",
    (kind) => {
      expect(() => assertManagedReviewCliCommand(kind, "1")).toThrow(
        "managed review deployment: unsupported CLI command",
      );
      expect(() => assertManagedReviewCliCommand(kind, undefined)).not.toThrow();
    },
  );

  it("rejects unsupported commands at the actual CLI entry", {
    timeout: stallTimeout(30_000),
  }, () => {
    const home = createIsolatedHome("managed-review-cli-");
    try {
      const run = runBunSync(["src/cli.ts", "doctor"], {
        cwd: resolve(import.meta.dirname, ".."),
        env: {
          ...home.env,
          RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT: "1",
          RELIQUARY_TC_NO_AUTO_SETUP: "1",
        },
      });
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("managed review deployment: unsupported CLI command");
    } finally {
      home.cleanup();
    }
  });
  it("permits the ordinary version command in the dedicated service", {
    timeout: stallTimeout(30_000),
  }, () => {
    const run = runBunSync(["src/cli.ts", "--version"], {
      cwd: resolve(import.meta.dirname, ".."),
      env: { RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT: "1" },
    });
    expect(run.code).toBe(0);
    expect(run.stdout).toMatch(/\d+\.\d+\.\d+/);
  });
});
