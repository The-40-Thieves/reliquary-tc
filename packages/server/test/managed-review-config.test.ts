import { readFileSync } from "node:fs";
import { type ServerConfig, ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it, vi } from "vitest";
import { run_git_sync } from "../src/cli/commands/git-sync";
import { finalizeConfig } from "../src/config/load";
import { assertManagedReviewConfig } from "../src/runtime/managed-review-config";
import { buildServerRuntime } from "../src/runtime/server-runtime";

function config() {
  const path = new URL("../../../deploy/config/managed-review.example.json", import.meta.url);
  return finalizeConfig(JSON.parse(readFileSync(path, "utf8")), {});
}

function onlyVault(cfg: ServerConfig) {
  const vault = cfg.vaults[0];
  if (!vault) throw new Error("managed test fixture has no vault");
  return vault;
}

const incompatible: Array<[string, (cfg: ServerConfig) => void]> = [
  [
    "securityProfile",
    (cfg) => {
      cfg.securityProfile = "trusted-local";
    },
  ],
  [
    "vaults",
    (cfg) => {
      cfg.vaults.push({ ...onlyVault(cfg), id: "second" });
    },
  ],
  [
    "vaults",
    (cfg) => {
      onlyVault(cfg).path = "/data/other";
    },
  ],
  [
    "cacheDir",
    (cfg) => {
      cfg.cacheDir = "/data/vault";
    },
  ],
  [
    "auth",
    (cfg) => {
      cfg.auth.mode = "none";
    },
  ],
  [
    "auth",
    (cfg) => {
      cfg.auth.as = undefined;
    },
  ],
  [
    "auth",
    (cfg) => {
      if (cfg.auth.as) cfg.auth.as.issuer = "http://localhost";
    },
  ],
  [
    "auth",
    (cfg) => {
      cfg.auth.resource = "https://other.example.invalid/mcp";
    },
  ],
  [
    "auth.requireJti",
    (cfg) => {
      cfg.auth.requireJti = false;
    },
  ],
  [
    "transports",
    (cfg) => {
      cfg.transports.stdio = true;
    },
  ],
  [
    "transports",
    (cfg) => {
      cfg.transports.http.enabled = false;
    },
  ],
  [
    "vault bridge or commands",
    (cfg) => {
      onlyVault(cfg).mode = "auto";
    },
  ],
  [
    "vault bridge or commands",
    (cfg) => {
      onlyVault(cfg).restApiUrl = "https://bridge.example.invalid";
    },
  ],
  [
    "uri.allowOsLaunch",
    (cfg) => {
      cfg.uri.allowOsLaunch = true;
    },
  ],
  [
    "experiential.captureContent",
    (cfg) => {
      cfg.experiential.captureContent = true;
    },
  ],
  [
    "sessions.autoOpen",
    (cfg) => {
      cfg.sessions.autoOpen = true;
    },
  ],
  [
    "maintenance.wikiPages",
    (cfg) => {
      cfg.maintenance.wikiPages.enabled = true;
    },
  ],
  [
    "custom provider module",
    (cfg) => {
      cfg.embeddings.provider = "module";
    },
  ],
  [
    "plur.command",
    (cfg) => {
      cfg.plur = { command: ["synthetic-plur"], apiPrefix: "", timeoutMs: 5000 };
    },
  ],
  [
    "toolVisibility.disabled (add_vault)",
    (cfg) => {
      cfg.toolVisibility?.disabled.splice(0, 1);
    },
  ],
  [
    "toolVisibility.disabled (session_rerun)",
    (cfg) => {
      cfg.toolVisibility?.disabled.pop();
    },
  ],
];

describe("managed deployment configuration", () => {
  it("accepts the dedicated configuration without enabling review", () => {
    expect(() => assertManagedReviewConfig(config(), "1")).not.toThrow();
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "accepts the marked deployment with the deployment key %s and the vault key %s",
    (global, vault) => {
      const cfg = config();
      cfg.managedReview.enabled = global;
      onlyVault(cfg).managedReview = { enabled: vault };
      expect(() => assertManagedReviewConfig(cfg, "1")).not.toThrow();
    },
  );

  it("leaves ordinary deployments unchanged", () => {
    const ordinary = ServerConfigSchema.parse({ vaults: [{ id: "ordinary", path: "." }] });
    expect(() => assertManagedReviewConfig(ordinary, undefined)).not.toThrow();
  });

  it("refuses raw argument retention in a managed deployment", () => {
    const cfg = config();
    cfg.sessions.traceContent = true;
    expect(() => assertManagedReviewConfig(cfg, "1")).toThrow("sessions.traceContent");
  });

  it.each(incompatible)("refuses incompatible %s", (field, change) => {
    const cfg = config();
    change(cfg);
    expect(() => assertManagedReviewConfig(cfg, "1")).toThrow(`incompatible ${field}`);
  });
});

describe("managed deployment configuration refusals", () => {
  it("refuses an invalid deployment marker without echoing it", () => {
    expect(() => assertManagedReviewConfig(config(), "invalid")).toThrow(
      "managed review deployment: incompatible deployment mode",
    );
  });

  it("refuses a Git-sync trigger configuration in the dedicated service", () => {
    vi.stubEnv("RELIQUARY_TC_VAULT_GIT_WEBHOOK_SECRET", "synthetic-test-value");
    try {
      expect(() => assertManagedReviewConfig(config(), "1")).toThrow(
        "managed review deployment: incompatible Git-sync webhook",
      );
      expect(() => assertManagedReviewConfig(config(), undefined)).not.toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("checks eligibility at the real runtime entry before initialization", async () => {
    vi.stubEnv("RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT", "1");
    try {
      const cfg = config();
      cfg.vaults = [];
      await expect(buildServerRuntime(cfg, undefined)).rejects.toThrow(
        "managed review deployment: incompatible vaults",
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses the Git-sync supervisor before starting its collaborators", async () => {
    vi.stubEnv("RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT", "1");
    const supervise = vi.fn(async () => 0);
    try {
      await expect(
        run_git_sync({ kind: "git-sync", once: false, supervise: true }, "linux", { supervise }),
      ).rejects.toThrow("managed review deployment: git-sync is not supported");
      expect(supervise).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
