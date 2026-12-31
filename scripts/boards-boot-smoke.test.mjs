// Tests for scripts/boards-boot-smoke.mjs over stand-in servers: whatever the server does, the script
// says what is wrong within its limit, and leaves neither the server nor its directory behind. The
// real builds are run by ci-docker, ci-first-run-smoke and publish.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const SMOKE = fileURLToPath(new URL("./boards-boot-smoke.mjs", import.meta.url));

/** Called as the server is: `<behavior> serve <config>`. Says its pid and directory first. */
const STAND_IN = `
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
const [behavior, , file] = process.argv.slice(2);
const { boards, transports } = JSON.parse(readFileSync(file, "utf8"));
console.log("stand-in " + JSON.stringify({ pid: process.pid, dir: process.cwd() }));
if (behavior === "exit") process.exit(3);
createServer((req, res) => {
  const home = req.url.endsWith("/home");
  if (behavior === "silent" || (behavior === "silent mcp" && !home)) return;
  if (behavior === "cut mcp" && !home) return req.socket.destroy();
  if (!home) return res.writeHead(401).end();
  if (!behavior.endsWith("body")) return res.end(boards.hosted[0].id);
  res.writeHead(200, { "content-length": "100" });
  res.write("{", () => behavior === "cut body" && req.socket.destroy());
}).listen(transports.http.port, "127.0.0.1");
`;

let dir;
let standIn;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "boards-boot-smoke-test-"));
  standIn = join(dir, "stand-in.mjs");
  writeFileSync(standIn, STAND_IN);
});
after(() => rmSync(dir, { recursive: true, force: true }));

function smoke(behavior, limit) {
  const env = { ...process.env, BOARDS_BOOT_SMOKE_LIMIT_MS: String(limit) };
  return spawnSync(process.execPath, [SMOKE, process.execPath, standIn, behavior], {
    encoding: "utf8",
    env,
    timeout: 30_000,
  });
}

test("a board that is served passes", () => {
  const { status, stdout, stderr } = smoke("fine", 20_000);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /the board is served/);
});

const late = /did not serve the board within 3000 ms/;
const broken = /a probe of \S+ failed/;
for (const [behavior, limit, says] of [
  ["silent", 3_000, late],
  ["silent body", 3_000, late],
  ["silent mcp", 3_000, late],
  ["cut body", 20_000, broken],
  ["cut mcp", 20_000, broken],
  ["exit", 20_000, /the server exited with status 3/],
]) {
  test(`a server that is "${behavior}" fails it and is cleaned up`, () => {
    const { status, stderr } = smoke(behavior, limit);
    assert.equal(status, 1, stderr);
    assert.match(stderr, says);
    const left = JSON.parse(/stand-in (.*)/.exec(stderr)[1]);
    assert.equal(existsSync(left.dir), false);
    assert.throws(() => process.kill(left.pid, 0), { code: "ESRCH" });
  });
}
