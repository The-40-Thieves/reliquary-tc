import { readFileSync } from "node:fs";
import { type ServerConfig, ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it } from "vitest";
import { finalizeConfig } from "../src/config/load";
import { managedReviewCheck, managedReviewDoctorView } from "../src/doctor/managed-review";
import { assembleDoctorReport } from "../src/doctor/run";
import type { CheckResult } from "../src/doctor/types";

function template(): ServerConfig {
  const path = new URL("../../../deploy/config/managed-review.example.json", import.meta.url);
  const cfg = finalizeConfig(JSON.parse(readFileSync(path, "utf8")), {});
  cfg.transports.http.trustedProxies = ["172.18.0.1"];
  return cfg;
}

function enable(cfg: ServerConfig, global: boolean, vault: boolean): ServerConfig {
  cfg.managedReview.enabled = global;
  const first = cfg.vaults[0];
  if (first) first.managedReview = { enabled: vault };
  return cfg;
}

function check(cfg: ServerConfig, mode: string | undefined): CheckResult {
  const made = managedReviewCheck(managedReviewDoctorView(cfg, mode));
  expect(made.id).toBe("managedReview.config");
  return made.run({ serverVersion: "test" }) as CheckResult;
}

const partial: Array<[marker: boolean, global: boolean, vault: boolean, missing: string]> = [
  [false, false, true, "RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT=1"],
  [false, true, false, "RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT=1"],
  [false, true, true, "RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT=1"],
  [true, false, false, "the root key managedReview.enabled"],
  [true, false, true, "the root key managedReview.enabled"],
  [true, true, false, "a vault key vaults[].managedReview.enabled"],
];

describe("doctor managed review check", () => {
  it("is ok and brief for an ordinary deployment", () => {
    const ordinary = ServerConfigSchema.parse({ vaults: [{ id: "ordinary", path: "." }] });
    const result = check(ordinary, undefined);
    expect(result.status).toBe("ok");
    expect(result.summary).toContain("off");
    expect(result.issues ?? []).toEqual([]);
  });

  it.each(partial)(
    "warns, and never fails, for marker %s, root key %s, vault key %s",
    (marker, global, vault, missing) => {
      const result = check(enable(template(), global, vault), marker ? "1" : undefined);
      expect(result.status).toBe("warning");
      expect(result.summary).toContain("off");
      expect((result.issues ?? []).join("\n")).toContain(missing);
    },
  );

  it("reports an invalid marker even when no config key is set", () => {
    const ordinary = ServerConfigSchema.parse({ vaults: [{ id: "ordinary", path: "." }] });
    const result = check(ordinary, "yes");
    expect(result.status).toBe("warning");
    expect(result.details).toMatchObject({ marker: "invalid" });
    expect((result.issues ?? []).join(" ")).toContain("the deployment marker");
  });

  it("is ok when all three switches are set and the template is complete", () => {
    const result = check(enable(template(), true, true), "1");
    expect(result.status).toBe("ok");
    expect(result.summary).toContain("on for vault managed");
    expect(result.details).toMatchObject({ marker: "set", rootKey: "true" });
  });

  it("warns about template settings without failing", () => {
    const cfg = enable(template(), true, true);
    cfg.transports.http.trustedProxies = [];
    cfg.writes.requireCas = false;
    const result = check(cfg, "1");
    expect(result.status).toBe("warning");
    const issues = (result.issues ?? []).join("\n");
    expect(issues).toContain("transports.http.trustedProxies");
    expect(issues).toContain("writes.requireCas");
  });

  it("fails when the marked service would refuse this configuration", () => {
    const cfg = enable(template(), true, true);
    cfg.sessions.traceContent = true;
    const result = check(cfg, "1");
    expect(result.status).toBe("fail");
    expect((result.issues ?? []).join("\n")).toContain("incompatible sessions.traceContent");
  });

  it("only warns about the same refusal when run from the host without the marker", () => {
    const cfg = enable(template(), true, true);
    cfg.sessions.traceContent = true;
    const result = check(cfg, undefined);
    expect(result.status).toBe("warning");
    expect((result.issues ?? []).join("\n")).toContain("incompatible sessions.traceContent");
  });

  it("never prints configured values", () => {
    const cfg = enable(template(), true, false);
    cfg.auth.jwtSecret = "synthetic-signing-value";
    const text = JSON.stringify(check(cfg, "1"));
    expect(text).not.toContain("synthetic-signing-value");
    expect(text).not.toContain("review.example.invalid");
  });

  it("is part of the assembled report when its view is supplied", async () => {
    const report = await assembleDoctorReport({
      config: {
        auth: { mode: "none", tokenTtlSeconds: 3600, readOnly: false },
        managedReview: managedReviewDoctorView(enable(template(), true, false), "1"),
      },
      profile: {
        serverVersion: "test",
        runtime: { name: "node", version: "0" },
        native: { loaded: false },
        obsidian: { installed: false, vaults: [] },
      } as never,
    });
    expect(report.checks["managedReview.config"]?.status).toBe("warning");
  });
});
