import { createHash } from "node:crypto";
import { createReadStream, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export async function releaseChecksums(root, manifest) {
  const files = new Map();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const paths = files.get(entry.name) ?? [];
    paths.push(join(entry.parentPath, entry.name));
    files.set(entry.name, paths);
  }
  const names = new Set();
  for (const line of manifest.trim().split(/\r?\n/)) {
    const match = /^[a-z-]+\t([a-zA-Z0-9._-]+)\.sigstore\.json$/.exec(line);
    if (!match || names.has(match[1]))
      throw new Error(`invalid or duplicate signature manifest entry: ${line}`);
    names.add(match[1]);
  }
  const rows = [];
  for (const name of [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const paths = files.get(name);
    if (paths?.length !== 1)
      throw new Error(`expected one built payload for ${name}, got ${paths?.length ?? 0}`);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(paths[0])) hash.update(chunk);
    rows.push(`${hash.digest("hex")}  ${name}`);
  }
  return `${rows.join("\n")}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 2)
    throw new Error("usage: node scripts/release-checksums.mjs (from release workspace)");
  process.stdout.write(
    await releaseChecksums("artifacts", readFileSync("signatures/signature-manifest.tsv", "utf8")),
  );
}
