import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scanSecrets, shannonEntropy } from "../src/search/secrets";
import { FAKE_AWS_ACCESS_KEY_ID } from "./helpers/fake-secrets";

describe("secret scan (W-INGEST pre-embed gate)", () => {
  it("keeps AWS access-key-shaped literals out of package source", () => {
    const cwd = fileURLToPath(new URL("../../../", import.meta.url));
    const files = spawnSync("git", ["ls-files", "--", "packages/server/test"], {
      cwd,
      encoding: "utf8",
    });
    expect(files.status, files.stderr).toBe(0);
    expect(files.stdout.trim().split("\n").length).toBeGreaterThan(100);

    const scan = spawnSync("git", ["grep", "-l", "-E", "AKIA[0-9A-Z]{16}", "--", "packages"], {
      cwd,
      encoding: "utf8",
    });
    expect(scan.status, scan.stdout || scan.stderr).toBe(1);
    expect(scan.stdout).toBe("");
    expect(scan.stderr).toBe("");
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
