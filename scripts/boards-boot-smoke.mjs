#!/usr/bin/env node
// boards-boot-smoke: start a BUILT server with one coordination board configured and check that it
// serves the board.
//
//   node scripts/boards-boot-smoke.mjs <server command...>
//     node scripts/boards-boot-smoke.mjs packages/server/dist/reliquary-tc-bun-linux-x64
//     node scripts/boards-boot-smoke.mjs bun packages/server/dist/cli.js
//   and inside the Docker image, with this file mounted (ci-docker.yml).
//
// The board host is loaded only when `boards` is configured, so an artifact that lost it, or its
// wasm file, passes every other smoke and then refuses to start for whoever configures a board.
// Run this where the repository's node_modules cannot be found, or it proves nothing: a bare
// specifier that resolves on the build machine is the failure it looks for.
//
// Imports only node builtins, so it runs alone, under Node or Bun.
// Exit: 0 the board is served; 1 it is not (the server's output is printed); 2 usage.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BOARD = "01J0000000000000000000000A";
/** For the start and every probe together. The environment variable is for the tests. */
const LIMIT_MS = Number(process.env.BOARDS_BOOT_SMOKE_LIMIT_MS ?? 60_000);

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("usage: node scripts/boards-boot-smoke.mjs <server command...>");
  process.exit(2);
}

const freePort = () =>
  new Promise((done, fail) => {
    const probe = createServer().once("error", fail);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

const root = mkdtempSync(join(tmpdir(), "boards-boot-smoke-"));
const vault = join(root, "vault");
mkdirSync(join(vault, "coord"), { recursive: true });
const origin = `http://127.0.0.1:${await freePort()}`;
const config = join(root, "config.json");
writeFileSync(
  config,
  JSON.stringify({
    cacheDir: join(root, "cache"),
    vaults: [{ id: "team", path: vault }],
    transports: { http: { enabled: true, host: "127.0.0.1", port: Number(new URL(origin).port) } },
    // The public address, which a board's home record names: https, though nothing here calls it.
    auth: {
      mode: "jwt",
      jwtSecret: "boards-boot-smoke".repeat(3),
      resource: "https://boards.test/mcp",
    },
    boards: { hosted: [{ id: BOARD, vault: "team", folder: "coord" }] },
  }),
);

// A path to an executable is taken from the caller's directory; a bare name (bun) from PATH. The
// server itself runs in the temporary directory, away from any node_modules.
const isPath = (value) => /[\\/]/.test(value);
const server = spawn(
  isPath(command) ? resolve(command) : command,
  [...args.map((a) => (isPath(a) ? resolve(a) : a)), "serve", config],
  { cwd: root, stdio: ["ignore", "pipe", "pipe"] },
);
let output = "";
let ended;
for (const stream of [server.stdout, server.stderr]) {
  stream.on("data", (chunk) => {
    output += chunk;
  });
}
server.on("error", (error) => {
  ended = `could not be started: ${error.message}`;
});
server.on("exit", (code, signal) => {
  ended ??= `exited with ${signal ?? `status ${code}`}`;
});

/** What is wrong with the served board, or undefined when it is served. Throws when a probe breaks
 *  off or `signal` ends it. */
async function problem(signal) {
  for (;;) {
    if (ended) return `the server ${ended}`;
    const home = await fetch(`${origin}/boards/${BOARD}/home`, { signal }).catch(() => undefined);
    if (home !== undefined) {
      const body = await home.text();
      if (home.status !== 200) return `the board's home record answered ${home.status}: ${body}`;
      if (!body.includes(BOARD)) return `the home record does not name the board: ${body}`;
      break;
    }
    signal.throwIfAborted();
    await new Promise((wait) => setTimeout(wait, 250));
  }
  const path = `/boards/${BOARD}/mcp`;
  const mcp = await fetch(`${origin}${path}`, { method: "POST", body: "{}", signal });
  return mcp.status === 401 ? undefined : `${path} without a token answered ${mcp.status}`;
}

const limit = AbortSignal.timeout(LIMIT_MS);
let found;
try {
  found = await problem(limit);
} catch (error) {
  if (ended) found = `the server ${ended}`;
  else if (limit.aborted) found = `${origin} did not serve the board within ${LIMIT_MS} ms`;
  else found = `a probe of ${origin} failed: ${error.message}`;
} finally {
  if (!ended) {
    const gone = new Promise((done) => server.once("exit", done));
    server.kill("SIGKILL");
    await gone;
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
if (found) {
  console.error(`${output}\nboards-boot-smoke: ${found}`);
  process.exit(1);
}
console.log("boards-boot-smoke: the board is served");
