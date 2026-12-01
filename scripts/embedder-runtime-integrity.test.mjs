import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { verifyRuntimeDirectory } from "./lib/embedder-runtime-integrity.mjs";

const identity = { name: "fixture-runtime", version: "1.2.3" };
const payload = { "runtime.node": "fixture binding", "runtime.dll": "fixture library" };
const files = Object.entries(payload).map(([name, bytes]) => ({
  name,
  size: Buffer.byteLength(bytes),
  sha256: createHash("sha256").update(bytes).digest("hex"),
}));

function fixture(t, metadata = true) {
  const dir = mkdtempSync(join(tmpdir(), "obtc-verify-runtime-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, bytes] of Object.entries(payload)) writeFileSync(join(dir, name), bytes);
  if (metadata) {
    writeFileSync(join(dir, "package.json"), JSON.stringify(identity));
    writeFileSync(join(dir, "LICENSE"), "fixture license");
  }
  return dir;
}

test("accepts exact pinned files in package and extracted layouts", (t) => {
  verifyRuntimeDirectory(fixture(t), files, identity);
  verifyRuntimeDirectory(fixture(t, false), files);
});

test("rejects incomplete or unexpected directory contents", (t) => {
  const dir = fixture(t);
  rmSync(join(dir, "runtime.dll"));
  assert.throws(() => verifyRuntimeDirectory(dir, files, identity), /missing/i);
  writeFileSync(join(dir, "runtime.dll"), payload["runtime.dll"]);
  mkdirSync(join(dir, "extra"));
  assert.throws(() => verifyRuntimeDirectory(dir, files, identity), /unexpected/i);
});

test("rejects size and digest mismatches in ordinary files", (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, "runtime.dll"), "short");
  assert.throws(() => verifyRuntimeDirectory(dir, files, identity), /size/i);
  writeFileSync(join(dir, "runtime.dll"), "x".repeat(files[1].size));
  assert.throws(() => verifyRuntimeDirectory(dir, files, identity), /checksum/i);
});

test("rejects package identity mismatches", (t) => {
  const dir = fixture(t);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...identity, version: "0.0.0" }));
  assert.throws(() => verifyRuntimeDirectory(dir, files, identity), /identity/i);
});

test("rejects a symbolic link in place of a pinned regular file", (t) => {
  const dir = fixture(t);
  const other = fixture(t, false);
  rmSync(join(dir, "runtime.dll"));
  try {
    symlinkSync(join(other, "runtime.dll"), join(dir, "runtime.dll"), "file");
  } catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes(error.code)) {
      t.skip("symbolic link creation is unavailable on this Windows host");
      return;
    }
    throw error;
  }
  assert.throws(() => verifyRuntimeDirectory(dir, files, identity), /regular file/i);
});
