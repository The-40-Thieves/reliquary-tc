import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseBunLock } from "./lib/bun-lock-workspace-versions.mjs";
import * as packages from "./lib/npm-tarball.mjs";
import { SQLITE_VEC_TARGETS } from "./lib/sqlite-vec-targets.mjs";

test("all platform packages have committed SHA-512 pins", () => {
  const lock = readFileSync(new URL("../bun.lock", import.meta.url), "utf8");
  const versions = parseBunLock(lock).packages["sqlite-vec"][2].optionalDependencies;
  for (const { pkg } of Object.values(SQLITE_VEC_TARGETS)) {
    assert.match(
      packages.lockedIntegrity(lock, pkg, versions[pkg]),
      /^sha512-[A-Za-z0-9+/]{86}==$/,
    );
  }
});

test("missing or different versions have no usable pin", () => {
  const lock = readFileSync(new URL("../bun.lock", import.meta.url), "utf8");
  assert.throws(() => packages.lockedIntegrity(lock, "sqlite-vec-linux-x64", "0.0.0"), /pin/i);
  assert.throws(() => packages.lockedIntegrity("{}", "sqlite-vec-linux-x64", "0.1.9"), /pin/i);
});

test("the download entry point requires a lockfile pin", async () => {
  await assert.rejects(packages.fetchVerifiedNpmPackage("sqlite-vec-linux-x64", "0.0.0"), /pin/i);
});

test("the download entry point is restricted to supported sqlite-vec packages", async () => {
  await assert.rejects(
    packages.fetchVerifiedNpmPackage("sqlite-vec", "0.1.9"),
    /unsupported platform package/i,
  );
});

test("checks ordinary fixture bytes against the expected digest", () => {
  const bytes = Buffer.from("package fixture");
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  packages.verifyTarballIntegrity(bytes, integrity);
  assert.throws(
    () => packages.verifyTarballIntegrity(Buffer.from("incomplete fixture"), integrity),
    /integrity/i,
  );
});

test("accepts a flat regular-file archive listing", () => {
  packages.validateArchiveListing("package/package.json\npackage/README.md\n", "- file\n- file\n");
});

test("requires regular files and a manifest in archive listings", () => {
  assert.throws(
    () => packages.validateArchiveListing("package/package.json\n", "l file\n"),
    /unexpected/i,
  );
  assert.throws(
    () => packages.validateArchiveListing("package/README.md\n", "- file\n"),
    /manifest/i,
  );
  assert.throws(
    () =>
      packages.validateArchiveListing(
        "package/package.json\npackage/subdir/README.md\n",
        "- file\n- file\n",
      ),
    /unexpected/i,
  );
});
