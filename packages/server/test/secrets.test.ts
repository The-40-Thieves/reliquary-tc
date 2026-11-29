import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scanSecrets, shannonEntropy } from "../src/search/secrets";
import { FAKE_AWS_ACCESS_KEY_ID, FAKE_AWS_SECRET_ACCESS_KEY } from "./helpers/fake-secrets";
import { makeTempDir, rmTemp } from "./tmp";

function assertTrackedSourceHygiene(cwd: string): void {
  const files = spawnSync("git", ["ls-files", "--", "packages/server/test"], {
    cwd,
    encoding: "utf8",
  });
  expect(files.status, files.stderr).toBe(0);
  expect(files.stdout.split("\n").filter(Boolean).length).toBeGreaterThan(0);

  const scan = spawnSync("git", ["grep", "-l", "-E", "AKIA[0-9A-Z]{16}", "--", "packages"], {
    cwd,
    encoding: "utf8",
  });
  expect(scan.status, scan.stdout || scan.stderr).toBe(1);
  expect(scan.stdout).toBe("");
  expect(scan.stderr).toBe("");
}

function withSourceCheckout(content: string | null, check: (cwd: string) => void): void {
  const cwd = makeTempDir("rtc-source-hygiene-");
  try {
    expect(spawnSync("git", ["init", "--quiet"], { cwd }).status).toBe(0);
    if (content !== null) {
      mkdirSync(join(cwd, "packages/server/test"), { recursive: true });
      writeFileSync(join(cwd, "packages/server/test/fixture.ts"), content);
      expect(spawnSync("git", ["add", "--", "packages"], { cwd }).status).toBe(0);
    }
    check(cwd);
  } finally {
    rmTemp(cwd);
  }
}

describe("secret scan (W-INGEST pre-embed gate)", () => {
  it("builds recognizable AWS example credentials in the shared helper", () => {
    expect(FAKE_AWS_ACCESS_KEY_ID).toMatch(/^AKIA[0-9A-Z]{16}$/);
    expect(FAKE_AWS_ACCESS_KEY_ID.slice(4)).toBe("X".repeat(16));
    expect(FAKE_AWS_SECRET_ACCESS_KEY).toMatch(/^[A-Za-z0-9/+]{30}EXAMPLEKEY$/);
  });

  it("keeps AWS access-key-shaped literals out of tracked package source", () => {
    // The public-source acceptance is git grep; untracked/generated files are not its inputs.
    assertTrackedSourceHygiene(fileURLToPath(new URL("../../../", import.meta.url)));
  });

  it("accepts a checkout with one clean tracked test source file", () => {
    withSourceCheckout("export const clean = true;\n", assertTrackedSourceHygiene);
  });

  it("rejects an empty tracked test source set rather than passing vacuously", () => {
    withSourceCheckout(null, (cwd) => {
      expect(() => assertTrackedSourceHygiene(cwd)).toThrow();
    });
  });

  it("flags credential shapes and reports class names only (never the value)", () => {
    const aws = scanSecrets(`aws key ${FAKE_AWS_ACCESS_KEY_ID} in a note`);
    expect(aws.clean).toBe(false);
    expect(aws.classes).toContain("aws_access_key_id");
    expect(aws.classes.join("|")).not.toContain("AKIA"); // value never leaks into classes

    expect(scanSecrets(`token ghp_${"a".repeat(36)}`).classes).toContain("github_token");
    const jwt = "eyJhbGciOiJIUzI1Ni012.eyJzdWIiOiIxMjM0NTY012.SflKxwRJSMeKKF2QT4012";
    expect(scanSecrets(jwt).classes).toContain("jwt");
  });

  it("passes clean prose and entropy-gates low-entropy placeholder assignments", () => {
    expect(scanSecrets("just some normal note content with no secrets").clean).toBe(true);
    // generic assignment whose value is a low-entropy placeholder must not trip.
    expect(scanSecrets(`api_key = "${"a".repeat(24)}"`).clean).toBe(true);
  });

  it("shannonEntropy is 0 for empty and positive for mixed content", () => {
    expect(shannonEntropy("")).toBe(0);
    expect(shannonEntropy("abcd1234XYZ")).toBeGreaterThan(2);
  });
});
