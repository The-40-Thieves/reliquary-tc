import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it } from "vitest";
import {
  formatManagedReviewBootNotice,
  managedReviewSwitches,
} from "../src/runtime/managed-review-status";

const config = (root: boolean, ...vaultKeys: boolean[]) =>
  ServerConfigSchema.parse({
    managedReview: { enabled: root },
    vaults: vaultKeys.map((enabled, index) => ({
      id: `v${index}`,
      path: `/tmp/v${index}`,
      managedReview: { enabled },
    })),
  });

const COMBINATIONS = [true, false].flatMap((marker) =>
  [true, false].flatMap((root) => [true, false].map((vault) => ({ marker, root, vault }))),
);

describe("managed review switches", () => {
  it.each(COMBINATIONS)("marker=$marker root=$root vault=$vault", ({ marker, root, vault }) => {
    const mode = marker ? "1" : undefined;
    const on = marker && root && vault;
    expect(managedReviewSwitches(config(root, vault), mode)).toEqual({
      deploymentMarker: marker,
      rootKey: root,
      vaults: [{ id: "v0", vaultKey: vault, managedReview: on }],
    });
    const notice = formatManagedReviewBootNotice(config(root, vault), mode);
    if (!marker && !root && !vault) return expect(notice).toBeUndefined();
    expect(notice).toMatch(/^managed review: .*\n$/);
    expect(notice?.includes("managed review: ON for v0")).toBe(on);
    expect(notice?.includes("managed review: off for every vault")).toBe(!on);
    expect(notice?.includes("deployment marker not set")).toBe(!marker);
    expect(notice?.includes("managedReview.enabled is false")).toBe(!root);
    expect(notice?.includes("no vault sets managedReview.enabled")).toBe(!vault);
  });

  it("names the vaults that are on and the ones that are not", () => {
    const notice = formatManagedReviewBootNotice(config(true, true, false, true), "1");
    expect(notice).toBe("managed review: ON for v0, v2; off for v1\n");
  });

  it("treats any marker value other than 1 as not set", () => {
    expect(managedReviewSwitches(config(true, true), "yes").deploymentMarker).toBe(false);
    expect(managedReviewSwitches(config(true, true), "").vaults[0]?.managedReview).toBe(false);
  });

  it("is printed with the other boot notices", () => {
    const source = readFileSync(
      resolve(import.meta.dirname, "../src/runtime/boot-notices.ts"),
      "utf8",
    );
    expect(source).toMatch(/process\.stderr\.write\(reviewNotice\)/);
    expect(source).toMatch(
      /formatManagedReviewBootNotice\(\s*config,\s*process\.env\.RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT/,
    );
  });
});
