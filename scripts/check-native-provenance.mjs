import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const REGISTRY = "https://registry.npmjs.org";
const PREDICATE = "https://slsa.dev/provenance/v1";

async function readMetadata({ name, version }) {
  const response = await fetch(
    `${REGISTRY}/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
    {
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
      cache: "no-store",
    },
  );
  return response.ok ? response.json() : null;
}

function hasProvenance(pkg, value) {
  if (value?.name !== pkg.name || value?.version !== pkg.version) return false;
  const attestation = value.dist?.attestations;
  if (attestation?.provenance?.predicateType !== PREDICATE) return false;
  try {
    const url = new URL(attestation.url);
    return (
      url.origin === REGISTRY &&
      decodeURIComponent(url.pathname) === `/-/npm/v1/attestations/${pkg.name}@${pkg.version}` &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

// This gate checks published registry metadata, not the cryptographic validity of an attestation.
// Retry propagation before refusing to publish the user-facing umbrella.
export async function verifyPlatformProvenance(
  packages,
  { read = readMetadata, attempts = 8, wait = () => sleep(5000) } = {},
) {
  if (!packages.length) throw new Error("no platform packages to verify");
  const missing = await Promise.all(
    packages.map(async (pkg) => {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          if (hasProvenance(pkg, await read(pkg))) return null;
        } catch {
          // Transient registry or parsing error; retry within the bounded propagation window.
        }
        if (attempt + 1 < attempts) await wait();
      }
      return `${pkg.name}@${pkg.version}`;
    }),
  );
  const failed = missing.filter(Boolean);
  if (failed.length) throw new Error(`missing npm provenance metadata: ${failed.join(", ")}`);
}

function platformPackages() {
  const native = JSON.parse(readFileSync("packages/native/package.json", "utf8"));
  const dirs = readdirSync("packages/native/npm", { withFileTypes: true }).filter((entry) =>
    entry.isDirectory(),
  );
  const packages = dirs.map(({ name }) =>
    JSON.parse(readFileSync(resolve("packages/native/npm", name, "package.json"), "utf8")),
  );
  if (
    !native.napi.targets.length ||
    packages.length !== native.napi.targets.length ||
    new Set(packages.map((pkg) => pkg.name)).size !== packages.length ||
    packages.some(
      (pkg, index) =>
        pkg.name !== `${native.name}-${dirs[index].name}` || pkg.version !== native.version,
    )
  ) {
    throw new Error(
      "generated platform manifests do not match the native target count, names and version",
    );
  }
  return packages;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const packages = platformPackages();
  await verifyPlatformProvenance(packages);
  console.log(`npm provenance metadata found for all ${packages.length} native platform packages`);
}
