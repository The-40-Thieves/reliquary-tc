import { describe, expect, it } from "vitest";
import { configJsonSchema, ServerConfigSchema } from "../src/index";

type Group = { description?: string; default?: unknown; properties: Record<string, Group> };

const base = { vaults: [{ id: "main", path: "/v" }] };

describe("managed review enablement keys", () => {
  it("defaults the deployment key to false", () => {
    expect(ServerConfigSchema.parse(base).managedReview.enabled).toBe(false);
    expect(ServerConfigSchema.parse({ ...base, managedReview: {} }).managedReview.enabled).toBe(
      false,
    );
  });

  it("defaults the vault key to false", () => {
    const absent = ServerConfigSchema.parse(base).vaults[0];
    expect(absent?.managedReview?.enabled ?? false).toBe(false);
    const empty = ServerConfigSchema.parse({
      vaults: [{ id: "main", path: "/v", managedReview: {} }],
    }).vaults[0];
    expect(empty?.managedReview?.enabled).toBe(false);
  });

  it("accepts both keys set to true", () => {
    const cfg = ServerConfigSchema.parse({
      managedReview: { enabled: true },
      vaults: [{ id: "main", path: "/v", managedReview: { enabled: true } }],
    });
    expect(cfg.managedReview.enabled).toBe(true);
    expect(cfg.vaults[0]?.managedReview?.enabled).toBe(true);
  });

  it("refuses a non-boolean value for either key", () => {
    expect(
      ServerConfigSchema.safeParse({ ...base, managedReview: { enabled: "yes" } }).success,
    ).toBe(false);
    expect(
      ServerConfigSchema.safeParse({
        vaults: [{ id: "main", path: "/v", managedReview: { enabled: 1 } }],
      }).success,
    ).toBe(false);
  });

  it("describes both keys for the generated reference", () => {
    const root = configJsonSchema() as { properties: Record<string, Group & { items: Group }> };
    const groups = [
      root.properties.managedReview,
      root.properties.vaults?.items.properties.managedReview,
    ];
    for (const group of groups) {
      expect(group?.description).toBeTruthy();
      expect(group?.properties.enabled?.description).toMatch(/managed review/i);
      expect(group?.properties.enabled?.default).toBe(false);
    }
  });
});
