import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createIsolatedHome } from "../scripts/lib/isolated-home.mjs";
import { assertManagedReviewCliCommand } from "../src/cli/managed-review-cli";
import { runBunSync } from "./spawn-cli";
import { stallTimeout } from "./stall-timeouts";

describe("dedicated managed deployment CLI", () => {
  it.each(["serve", "auth", "doctor", "version", "help", "error"] as const)(
    "permits %s for the dedicated service and its administrator",
    (kind) => {
      expect(() => assertManagedReviewCliCommand(kind, "1")).not.toThrow();
    },
  );

  it.each(["index", "reflect", "memory-import", "rerun", "setup", "git-sync"] as const)(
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
      const run = runBunSync(["src/cli.ts", "index"], {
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
  it("runs doctor at the actual CLI entry and reports the managed review check", {
    timeout: stallTimeout(60_000),
  }, () => {
    const home = createIsolatedHome("managed-review-doctor-");
    try {
      const configPath = join(home.root, "config.json");
      const vault = join(home.root, "vault");
      mkdirSync(vault);
      const config = {
        vaults: [{ id: "managed", path: vault, managedReview: { enabled: true } }],
        cacheDir: join(home.root, "cache"),
      };
      writeFileSync(configPath, JSON.stringify(config));
      const run = runBunSync(["src/cli.ts", "doctor", configPath, "--json"], {
        cwd: resolve(import.meta.dirname, ".."),
        env: {
          ...home.env,
          RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT: "1",
          RELIQUARY_TC_NO_AUTO_SETUP: "1",
        },
      });
      expect(run.stderr).not.toContain("unsupported CLI command");
      const check = JSON.parse(run.stdout).checks["managedReview.config"];
      expect(check.status).toBe("fail");
      expect(check.issues).toContain("missing the root key managedReview.enabled");
      expect(check.issues.join("\n")).toContain("the marked service refuses this configuration");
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
