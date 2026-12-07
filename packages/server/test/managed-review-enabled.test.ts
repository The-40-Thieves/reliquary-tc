import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it } from "vitest";
import { isManagedReviewEnabled } from "../src/runtime/managed-review-enabled";

function configWith(global: boolean, vault: boolean) {
  return ServerConfigSchema.parse({
    managedReview: { enabled: global },
    vaults: [
      { id: "main", path: "/v", managedReview: { enabled: vault } },
      { id: "other", path: "/w" },
    ],
  });
}

const combinations: Array<[marker: boolean, global: boolean, vault: boolean, expected: boolean]> = [
  [false, false, false, false],
  [false, false, true, false],
  [false, true, false, false],
  [false, true, true, false],
  [true, false, false, false],
  [true, false, true, false],
  [true, true, false, false],
  [true, true, true, true],
];

describe("isManagedReviewEnabled", () => {
  it.each(combinations)(
    "marker %s, deployment key %s, vault key %s gives %s",
    (marker, global, vault, expected) => {
      const mode = marker ? "1" : undefined;
      expect(isManagedReviewEnabled(configWith(global, vault), mode, "main")).toBe(expected);
    },
  );

  it("is false for a vault that does not set its own key", () => {
    expect(isManagedReviewEnabled(configWith(true, true), "1", "other")).toBe(false);
  });

  it("is false for an unknown vault", () => {
    expect(isManagedReviewEnabled(configWith(true, true), "1", "missing")).toBe(false);
  });

  it.each(["", "0", "true", "yes", " 1"])("is false for the marker value %j", (mode) => {
    expect(isManagedReviewEnabled(configWith(true, true), mode, "main")).toBe(false);
  });
});
