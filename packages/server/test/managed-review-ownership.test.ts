import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { finalizeConfig } from "../src/config/load";
import {
  acquireManagedReviewOwnership,
  captureManagedDirectoryIdentity,
} from "../src/runtime/managed-review-ownership";
import { buildServerRuntime } from "../src/runtime/server-runtime";

vi.mock("../src/vault/native-io", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/vault/native-io")>()),
  nativeIo: null,
}));

const stores = vi.hoisted(() => vi.fn());
vi.mock("../src/runtime/stores", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/runtime/stores")>()),
  wireStoresBehindBootstrapBarrier: stores,
}));

function config() {
  const path = new URL("../../../deploy/config/managed-review.example.json", import.meta.url);
  return finalizeConfig(JSON.parse(readFileSync(path, "utf8")), {});
}

describe("managed runtime native ownership prerequisite", () => {
  it("checks canonical vault and cache identities against the acquired lease", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "rtc-managed-identity-")));
    const vault = join(root, "vault");
    const cache = join(root, "cache");
    try {
      mkdirSync(vault);
      mkdirSync(cache);
      let held = true;
      const current = captureManagedDirectoryIdentity(
        vault,
        cache,
        (path) => held && path === vault,
      );
      expect(current()).toBe(true);
      held = false;
      expect(current()).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not require native ownership in an ordinary deployment", () => {
    expect(() => acquireManagedReviewOwnership(config(), undefined)).not.toThrow();
  });

  it("requires a current Linux native ownership primitive before opening stores", async () => {
    vi.stubEnv("RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT", "1");
    try {
      await expect(buildServerRuntime(config(), undefined)).rejects.toThrow(
        "managed review deployment: native Linux ownership lease required",
      );
      expect(stores).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
