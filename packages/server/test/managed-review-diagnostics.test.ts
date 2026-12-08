import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type ServerConfig, ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it, vi } from "vitest";
import { createIsolatedHome } from "../scripts/lib/isolated-home.mjs";
import { finalizeConfig } from "../src/config/load";
import {
  managedReviewStartupWarnings,
  managedReviewSwitches,
  managedReviewTemplateWarnings,
  warnManagedReviewConfig,
} from "../src/runtime/managed-review-diagnostics";
import { runBunSync } from "./spawn-cli";
import { stallTimeout } from "./stall-timeouts";

const MARKER = "the deployment marker RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT=1";
const ROOT_KEY = "the root key managedReview.enabled";
const VAULT_KEY = "a vault key vaults[].managedReview.enabled";

function switched(global: boolean, vault: boolean): ServerConfig {
  const cfg = ServerConfigSchema.parse({
    vaults: ["main", "other"].map((id) => ({ id, path: `/${id}` })),
  });
  cfg.managedReview.enabled = global;
  const first = cfg.vaults[0];
  if (first && vault) first.managedReview = { enabled: true };
  return cfg;
}

function template(): ServerConfig {
  const path = new URL("../../../deploy/config/managed-review.example.json", import.meta.url);
  return finalizeConfig(JSON.parse(readFileSync(path, "utf8")), {});
}

type Combination = [marker: boolean, global: boolean, vault: boolean, missing: string[]];
const combinations: Combination[] = [
  [false, false, true, [MARKER, ROOT_KEY]],
  [false, true, false, [MARKER, VAULT_KEY]],
  [false, true, true, [MARKER]],
  [true, false, false, [ROOT_KEY, VAULT_KEY]],
  [true, false, true, [ROOT_KEY]],
  [true, true, false, [VAULT_KEY]],
];

describe("managed review switch diagnostics", () => {
  it("reports an ordinary deployment as off with nothing missing", () => {
    const state = managedReviewSwitches(switched(false, false), undefined);
    expect(state).toMatchObject({ state: "off", marker: "unset", deploymentKey: false });
    expect(state.missing).toEqual([]);
    expect(managedReviewStartupWarnings(switched(false, false), undefined)).toEqual([]);
  });

  it("reports all three switches as on for the vault that sets its key", () => {
    const state = managedReviewSwitches(switched(true, true), "1");
    expect(state.state).toBe("on");
    expect(state.missing).toEqual([]);
    expect(state.vaults).toEqual([
      { id: "main", key: true },
      { id: "other", key: false },
    ]);
  });

  it.each(combinations)(
    "marker %s, root key %s, vault key %s names what is missing",
    (marker, global, vault, missing) => {
      const mode = marker ? "1" : undefined;
      const state = managedReviewSwitches(switched(global, vault), mode);
      expect(state.state).toBe("partial");
      expect(state.missing).toEqual(missing);
      const lines = managedReviewStartupWarnings(switched(global, vault), mode);
      expect(lines[0]).toContain("managed review is off");
      for (const name of missing) expect(lines[0]).toContain(name);
    },
  );

  it.each(["", "0", "true"])("treats the marker value %j as not set", (mode) => {
    const state = managedReviewSwitches(switched(true, true), mode);
    expect(state.state).toBe("partial");
    expect(state.missing).toEqual([MARKER]);
  });
});

describe("managed deployment template diagnostics", () => {
  it("ships a trusted proxy entry that is only a placeholder", () => {
    const cfg = template();
    expect(cfg.transports.http.trustedProxies).toEqual(["192.0.2.1"]);
    expect(managedReviewTemplateWarnings(cfg)).toEqual([
      expect.stringContaining("transports.http.trustedProxies"),
    ]);
  });

  it("is quiet once a real proxy address is configured", () => {
    const cfg = template();
    cfg.transports.http.trustedProxies = ["172.18.0.1"];
    expect(managedReviewTemplateWarnings(cfg)).toEqual([]);
  });

  it("warns when no proxy is trusted", () => {
    const cfg = template();
    cfg.transports.http.trustedProxies = [];
    expect(managedReviewTemplateWarnings(cfg).join("\n")).toContain("trustedProxies");
  });

  it("warns when the issuer host is not an allowed host", () => {
    const cfg = template();
    cfg.transports.http.trustedProxies = ["172.18.0.1"];
    cfg.transports.http.allowedHosts = ["other.example.invalid"];
    expect(managedReviewTemplateWarnings(cfg)).toEqual([
      expect.stringContaining("transports.http.allowedHosts"),
    ]);
  });

  it("accepts the issuer host written with its port", () => {
    const cfg = template();
    cfg.transports.http.trustedProxies = ["172.18.0.1"];
    cfg.transports.http.allowedHosts = ["review.example.invalid:443"];
    expect(managedReviewTemplateWarnings(cfg)).toEqual([]);
  });

  it("only warns, and never refuses, when compare-and-swap is turned off", () => {
    const cfg = template();
    cfg.transports.http.trustedProxies = ["172.18.0.1"];
    expect(cfg.writes.requireCas).toBe(true);
    cfg.writes.requireCas = false;
    expect(managedReviewTemplateWarnings(cfg)).toEqual([
      expect.stringContaining("writes.requireCas"),
    ]);
  });

  it("prints key names and vault ids only, never configured values", () => {
    const cfg = template();
    cfg.managedReview.enabled = true;
    cfg.auth.jwtSecret = "synthetic-signing-value";
    cfg.transports.http.allowedHosts = [];
    cfg.writes.requireCas = false;
    const text = managedReviewStartupWarnings(cfg, "1").join("\n");
    expect(text).toContain("vaults[].managedReview.enabled");
    expect(text).not.toContain("synthetic-signing-value");
    expect(text).not.toContain("review.example.invalid");
    expect(text).not.toContain("192.0.2.1");
  });
});

describe("managed review startup notices", () => {
  it("says nothing about template settings for an unmarked deployment", () => {
    const ordinary = ServerConfigSchema.parse({
      vaults: [{ id: "ordinary", path: "." }],
      transports: { http: { enabled: true } },
    });
    expect(ordinary.writes.requireCas).toBe(false);
    expect(ordinary.transports.http.trustedProxies).toEqual([]);
    const write = vi.fn();
    warnManagedReviewConfig(ordinary, undefined, write);
    expect(write).not.toHaveBeenCalled();
  });

  it("adds the template notices only for a marked deployment", () => {
    const cfg = template();
    cfg.managedReview.enabled = true;
    const first = cfg.vaults[0];
    if (first) first.managedReview = { enabled: true };
    expect(managedReviewStartupWarnings(cfg, undefined)).toHaveLength(1);
    const marked = managedReviewStartupWarnings(cfg, "1");
    expect(marked).toHaveLength(1);
    expect(marked[0]).toContain("trustedProxies");
  });

  it("prints one prefixed line per finding", () => {
    const write = vi.fn();
    warnManagedReviewConfig(switched(true, true), undefined, write);
    expect(write.mock.calls).toEqual([
      [`reliquary-tc: managed review is off: missing ${MARKER}\n`],
    ]);
  });

  it("warns at the real serve entry, and changes no refusal", {
    timeout: stallTimeout(60_000),
  }, () => {
    const home = createIsolatedHome("managed-review-serve-");
    try {
      const configPath = join(home.root, "config.json");
      const vault = join(home.root, "vault");
      mkdirSync(vault);
      const config = {
        managedReview: { enabled: true },
        vaults: [{ id: "managed", path: vault }],
        cacheDir: join(home.root, "cache"),
      };
      writeFileSync(configPath, JSON.stringify(config));
      const run = runBunSync(["src/cli.ts", "serve", configPath], {
        cwd: resolve(import.meta.dirname, ".."),
        env: {
          ...home.env,
          RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT: "1",
          RELIQUARY_TC_NO_AUTO_SETUP: "1",
        },
      });
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain(`reliquary-tc: managed review is off: missing ${VAULT_KEY}`);
      expect(run.stderr).toContain("managed review deployment: incompatible securityProfile");
    } finally {
      home.cleanup();
    }
  });
});
