import { describe, expect, it } from "vitest";
import { assertManagedMountLayout } from "../src/runtime/managed-review-mounts";

const layout = [
  "21 10 0:42 / / ro,relatime - overlay overlay rw",
  "22 21 0:43 / /proc rw,nosuid,nodev,noexec - proc proc rw",
  "23 21 0:44 / /tmp rw,nosuid,nodev,noexec - tmpfs tmpfs rw",
  "24 21 8:1 /volumes/root /data ro,relatime - ext4 /dev/sda1 rw",
  "25 24 8:1 /volumes/vault /data/vault rw,relatime - ext4 /dev/sda1 rw",
  "26 24 8:1 /volumes/cache /data/cache rw,relatime - ext4 /dev/sda1 rw",
  "27 21 8:1 /config.json /config/reliquary-tc.config.json ro,relatime - ext4 /dev/sda1 rw",
];

describe("managed storage mount layout", () => {
  it("accepts the dedicated split-volume layout", () => {
    expect(() => assertManagedMountLayout(layout.join("\n"))).not.toThrow();
  });

  it("requires the read-only parent volume", () => {
    const missingParent = layout.filter((line) => !line.includes(" /data "));
    expect(() => assertManagedMountLayout(missingParent.join("\n"))).toThrow(
      "managed review deployment: incompatible mount layout",
    );
  });

  it("requires the private state volume", () => {
    const missingCache = layout.filter((line) => !line.includes(" /data/cache "));
    expect(() => assertManagedMountLayout(missingCache.join("\n"))).toThrow(
      "managed review deployment: incompatible mount layout",
    );
  });

  it("requires read-only root and configuration mounts", () => {
    for (const point of [" / ro,", " /config/reliquary-tc.config.json ro,"]) {
      const changed = layout.join("\n").replace(point, point.replace(" ro,", " rw,"));
      expect(() => assertManagedMountLayout(changed)).toThrow(
        "managed review deployment: incompatible mount layout",
      );
    }
  });

  it("requires a writable vault and cache", () => {
    for (const point of ["/data/vault", "/data/cache"]) {
      const changed = layout.join("\n").replace(` ${point} rw,`, ` ${point} ro,`);
      expect(() => assertManagedMountLayout(changed)).toThrow(
        "managed review deployment: incompatible mount layout",
      );
    }
  });

  it("refuses an incomplete mount record", () => {
    expect(() => assertManagedMountLayout(`${layout.join("\n")}\n28 21`)).toThrow(
      "managed review deployment: incompatible mount layout",
    );
  });

  it("requires the fixed data layout without additional storage volumes", () => {
    const additional = "28 26 8:1 /volumes/models /data/cache/models rw - ext4 /dev/sda1 rw";
    expect(() => assertManagedMountLayout([...layout, additional].join("\n"))).toThrow(
      "managed review deployment: incompatible mount layout",
    );
  });
});
