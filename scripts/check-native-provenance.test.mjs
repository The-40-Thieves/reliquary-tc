import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { verifyPlatformProvenance } from "./check-native-provenance.mjs";

const packages = ["linux-x64-gnu", "darwin-arm64"].map((target) => ({
  name: `@the-40-thieves/reliquary-tc-native-${target}`,
  version: "2.0.1",
}));

const metadata = ({ name, version }) => ({
  name,
  version,
  dist: {
    attestations: {
      url: `https://registry.npmjs.org/-/npm/v1/attestations/${name}@${version}`,
      provenance: { predicateType: "https://slsa.dev/provenance/v1" },
    },
  },
});

test("requires provenance on every exact platform version", async () => {
  await verifyPlatformProvenance(packages, {
    read: async (pkg) => metadata(pkg),
    attempts: 1,
  });
  await assert.rejects(
    verifyPlatformProvenance(packages, {
      read: async (pkg) => (pkg === packages[0] ? metadata(pkg) : { ...pkg, dist: {} }),
      attempts: 1,
    }),
    /darwin-arm64@2\.0\.1/,
  );
});

test("retries propagation but rejects a mismatched version or missing provenance predicate", async () => {
  let reads = 0;
  await verifyPlatformProvenance([packages[0]], {
    read: async (pkg) => (++reads === 1 ? null : metadata(pkg)),
    attempts: 2,
    wait: async () => {},
  });
  assert.equal(reads, 2);
  for (const value of [
    { ...metadata(packages[0]), version: "2.0.0" },
    { ...packages[0], dist: { attestations: { url: "https://registry.npmjs.org/example" } } },
  ]) {
    await assert.rejects(
      verifyPlatformProvenance([packages[0]], {
        read: async () => value,
        attempts: 1,
      }),
      /linux-x64-gnu/,
    );
  }
});

test("refuses an empty target set and verifies before publishing umbrellas", async () => {
  await assert.rejects(verifyPlatformProvenance([], { attempts: 1 }), /no platform packages/);
  const workflow = readFileSync(
    new URL("../.github/workflows/publish.yml", import.meta.url),
    "utf8",
  );
  const verify = workflow.indexOf("node scripts/check-native-provenance.mjs");
  assert.ok(verify > workflow.indexOf("napi pre-publish -t npm"));
  assert.ok(verify < workflow.indexOf("- name: publish umbrellas"));
});
