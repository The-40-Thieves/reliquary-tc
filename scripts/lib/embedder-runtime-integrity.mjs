import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

function expectedRuntimeFiles(files, identity) {
  if (!Array.isArray(files) || files.length === 0) throw new Error("runtime pins are missing");
  const expected = new Set(identity ? ["package.json", "LICENSE"] : []);
  for (const file of files) {
    if (
      typeof file.name !== "string" ||
      !file.name ||
      basename(file.name) !== file.name ||
      file.name === "." ||
      file.name === ".." ||
      /[\\/:]/.test(file.name) ||
      expected.has(file.name) ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0 ||
      !/^[a-f0-9]{64}$/.test(file.sha256)
    ) {
      throw new Error("invalid runtime file pin");
    }
    expected.add(file.name);
  }
  return expected;
}

/** Check the complete runtime payload against the trusted base package's pins. Package
 *  installs also carry two non-executable metadata files; extracted runtimes carry only pins. */
export function verifyRuntimeDirectory(dir, files, identity) {
  if (!lstatSync(dir).isDirectory()) throw new Error("runtime must be a regular directory");
  const expected = expectedRuntimeFiles(files, identity);
  const actual = new Set(readdirSync(dir));
  for (const name of expected) {
    if (!actual.has(name)) throw new Error(`missing runtime file ${name}`);
    if (!lstatSync(join(dir, name)).isFile()) {
      throw new Error(`runtime file ${name} must be a regular file`);
    }
  }
  for (const name of actual) {
    if (!expected.has(name)) throw new Error(`unexpected runtime file ${name}`);
  }
  if (identity) {
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (manifest.name !== identity.name || manifest.version !== identity.version) {
      throw new Error("runtime package identity does not match the pinned package");
    }
  }
  for (const file of files) {
    const path = join(dir, file.name);
    if (lstatSync(path).size !== file.size) {
      throw new Error(`runtime file ${file.name} size does not match its pin`);
    }
    const bytes = readFileSync(path);
    if (bytes.byteLength !== file.size) {
      throw new Error(`runtime file ${file.name} size does not match its pin`);
    }
    if (createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
      throw new Error(`runtime file ${file.name} checksum does not match its pin`);
    }
  }
}
