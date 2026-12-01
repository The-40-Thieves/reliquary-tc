// Fetch cross-platform npm packages for release builds using the committed lockfile as
// the trust source. Do not obtain the expected digest from the download server.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseBunLock } from "./bun-lock-workspace-versions.mjs";
import { SQLITE_VEC_TARGETS } from "./sqlite-vec-targets.mjs";
import { trustedExecutable } from "./trusted-exec.mjs";

const SHA512 = /^sha512-[A-Za-z0-9+/]{86}==$/;

export function lockedIntegrity(lockText, name, version) {
  const entry = parseBunLock(lockText).packages?.[name];
  if (
    !Array.isArray(entry) ||
    entry[0] !== `${name}@${version}` ||
    entry[1] !== "" ||
    typeof entry[3] !== "string" ||
    !SHA512.test(entry[3])
  ) {
    throw new Error(`No registry integrity pin in bun.lock for ${name}@${version}`);
  }
  return entry[3];
}

export function verifyTarballIntegrity(bytes, integrity) {
  const actual = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (!SHA512.test(integrity) || actual !== integrity) {
    throw new Error("npm tarball integrity mismatch");
  }
}

/** Only flat, regular package files are needed by the release consumers. */
export function validateArchiveListing(names, details) {
  const entries = names.trimEnd().split(/\r?\n/);
  const types = details.trimEnd().split(/\r?\n/);
  const seen = new Set();
  if (entries.length !== types.length) throw new Error("Inconsistent package archive listing");
  for (const [i, name] of entries.entries()) {
    const type = types[i][0];
    const regularFile = /^package\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && type === "-";
    if ((!regularFile && !(name === "package/" && type === "d")) || seen.has(name.toLowerCase())) {
      throw new Error("Unexpected package archive entry");
    }
    seen.add(name.toLowerCase());
  }
  if (!seen.has("package/package.json")) throw new Error("Package manifest missing from archive");
}

/** Returns the unpacked package directory. The caller removes its parent when done. */
export async function fetchVerifiedNpmPackage(name, version, log = () => {}) {
  if (!Object.values(SQLITE_VEC_TARGETS).some((target) => target.pkg === name)) {
    throw new Error("unsupported platform package");
  }
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version)) {
    throw new Error("invalid platform package version");
  }
  const spec = `${name}@${version}`;
  const integrity = lockedIntegrity(
    readFileSync(new URL("../../bun.lock", import.meta.url), "utf8"),
    name,
    version,
  );
  const safeName = encodeURIComponent(name);
  const safeVersion = encodeURIComponent(version);
  const url = new URL("https://registry.npmjs.org");
  url.pathname = `/${safeName}/-/${safeName}-${safeVersion}.tgz`;
  const response = await fetch(url, {
    redirect: "error",
  });
  if (!response.ok) throw new Error(`Registry returned ${response.status} for ${spec}`);
  const tgz = Buffer.from(await response.arrayBuffer());
  verifyTarballIntegrity(tgz, integrity);
  log(`${spec} integrity verified against bun.lock (sha512)`);

  const work = mkdtempSync(join(tmpdir(), "obtc-npm-"));
  try {
    writeFileSync(join(work, "package.tgz"), tgz);
    const tar = trustedExecutable("tar");
    const list = (flag) =>
      execFileSync(tar, [flag, "package.tgz"], { cwd: work, encoding: "utf8" });
    validateArchiveListing(list("-tzf"), list("-tvzf"));
    // Keep the archive name relative for GNU tar on Windows, which treats a colon as remote.
    execFileSync(tar, ["-xzf", "package.tgz"], { cwd: work });
    return join(work, "package");
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw error;
  }
}
