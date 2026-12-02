import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { releaseChecksums } from "./release-checksums.mjs";

test("release command uses the fixed workflow artifact and signature directories", () => {
  const root = mkdtempSync(join(tmpdir(), "release-checksums-cli-"));
  try {
    mkdirSync(join(root, "artifacts"));
    mkdirSync(join(root, "signatures"));
    writeFileSync(join(root, "artifacts", "main.js"), "fixture");
    writeFileSync(
      join(root, "signatures", "signature-manifest.tsv"),
      "plugin-main\tmain.js.sigstore.json\n",
    );
    const result = spawnSync(
      process.execPath,
      [join(import.meta.dirname, "release-checksums.mjs")],
      {
        cwd: root,
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      result.stdout,
      `${createHash("sha256").update("fixture").digest("hex")}  main.js\n`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("checksums name every signed payload using the downloaded asset basename", async () => {
  const root = mkdtempSync(join(tmpdir(), "release-checksums-"));
  try {
    const files = [
      "reliquary-tc-native.linux-x64-gnu.node",
      "main.js",
      "manifest.json",
      "styles.css",
    ];
    mkdirSync(join(root, "native"));
    mkdirSync(join(root, "plugin"));
    for (const [i, name] of files.entries()) {
      writeFileSync(join(root, i === 0 ? "native" : "plugin", name), name);
    }
    const manifest = files
      .map((name, i) => `${i === 0 ? "native" : "plugin"}\t${name}.sigstore.json`)
      .join("\n");
    const checksums = await releaseChecksums(root, manifest);
    for (const name of files) {
      assert.ok(
        checksums.includes(`${createHash("sha256").update(name).digest("hex")}  ${name}\n`),
      );
    }
    assert.equal(checksums.trim().split("\n").length, files.length);
    await assert.rejects(
      releaseChecksums(root, `${manifest}\nnative\tmissing.node.sigstore.json`),
      /missing.node/,
    );
    writeFileSync(join(root, "native", "main.js"), "duplicate");
    await assert.rejects(releaseChecksums(root, manifest), /main.js/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
