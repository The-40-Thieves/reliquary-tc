// A static token for a background program: minted with the real `token mint` command from the config
// a server with two boards runs on, then used at that server. The refusals of the command itself are
// in test/token-mint.test.ts; the board host needs Bun, so this runs here.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpAgent } from "@the-40-thieves/caravanserai-conformance/driver";
import { boardResources } from "../src/auth/resource-set";
import { parseCliArgs } from "../src/cli/args";
import { run_auth } from "../src/cli/commands/auth";
import { run_token_mint } from "../src/cli/commands/token-mint";
import { resolveServeConfig } from "../src/cli/resolve-config";
import { type Booted, boot, browserAt, httpOnly, ORIGIN } from "./boards-boot";

const board = "01J0000000000000000000000A";
const other = "01J0000000000000000000000B";
const resource = `${ORIGIN}/mcp`;

let root = "";
let configPath = "";
let server: Booted | undefined;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "reliquary-boards-mint-"));
  configPath = join(root, "config.json");
  const vault = join(root, "team");
  mkdirSync(vault);
  const persona = (agent: string, ...scopes: string[]) => ({ vaults: ["team"], scopes, agent });
  writeFileSync(
    configPath,
    JSON.stringify({
      cacheDir: join(root, "cache"),
      vaults: [{ id: "team", path: vault }],
      auth: { mode: "jwt", jwtSecret: "s".repeat(48), resource },
      transports: await httpOnly(),
      personas: {
        writer: persona("codex@cave", "read:notes", "write:notes"),
        reader: persona("watcher@cave", "read:notes"),
      },
      boards: { hosted: [board, other].map((id) => ({ id, vault: "team", folder: "coord" })) },
    }),
  );
  server = await boot(resolveServeConfig(configPath));
});

afterAll(async () => {
  await server?.wiring.close();
  rmSync(root, { recursive: true, force: true });
});

/** The token `reliquary-tc token mint` prints for a background program that speaks as `persona`. */
async function mint(persona: string, ...more: string[]) {
  let printed = "";
  const out = spyOn(process.stdout, "write").mockImplementation((text) => {
    printed += String(text);
    return true;
  });
  try {
    const args = ["token", "mint", configPath, "--sub", "nightly", "--persona", persona, "--json"];
    const cmd = parseCliArgs([...args, ...more]);
    if (cmd.kind !== "token-mint") throw new Error(JSON.stringify(cmd));
    await run_token_mint(cmd);
  } finally {
    out.mockRestore();
  }
  return JSON.parse(printed) as { token: string; claims: { jti: string } };
}

const local = () => {
  if (server === undefined) throw new Error("not started");
  return server.at;
};

/** The status of an MCP `initialize` at `path`. */
async function status(path: string, token: string): Promise<number> {
  const res = await browserAt(local()).app.request(ORIGIN + path, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "nightly", version: "0" },
      },
    }),
  });
  await res.body?.cancel();
  return res.status;
}

const card = (n: string) => ({
  envelope: {
    v: 1,
    board,
    message_id: `01J000000000000000000001${n}A`,
    recipient: "@board",
    kind: "card.create",
    card: { id: `01J000000000000000000002${n}A` },
    payload: { title: n },
  },
});

/** What a call of the board's tools with `token` answers. */
async function call(token: string, tool: string, args: Record<string, unknown>) {
  const agent = await mcpAgent(new URL(`${local()}/boards/${board}/mcp`), token);
  try {
    return await agent.call(tool, args);
  } finally {
    await agent.close();
  }
}

test("a minted board token reads and sends as its persona, there and nowhere else, until it is revoked", async () => {
  const { token, claims } = await mint("writer", "--aud", boardResources(resource, board).home);
  expect(await call(token, "whoami", { board })).toMatchObject({
    error: false,
    out: { agent: "codex@cave" },
  });
  expect(await call(token, "send", card("1"))).toMatchObject({ error: false });
  expect(JSON.stringify(await call(token, "ready", { board }))).toContain(
    card("1").envelope.card.id,
  );

  expect(await status("/mcp", token)).toBe(401);
  expect(await status(`/boards/${other}/mcp`, token)).toBe(401);
  expect(await status(`/boards/${board}/mcp`, token)).toBe(200);

  const said = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    const revoke = parseCliArgs(["auth", "revoke", claims.jti, "--config", configPath]);
    if (revoke.kind !== "auth") throw new Error(JSON.stringify(revoke));
    await run_auth(revoke);
  } finally {
    said.mockRestore();
  }
  expect(await status(`/boards/${board}/mcp`, token)).toBe(401);
}, 20_000);

test("a persona that only reads gets a token that only reads", async () => {
  const { token } = await mint("reader", "--aud", boardResources(resource, board).mcp);
  expect(await call(token, "ready", { board })).toMatchObject({ error: false });
  const refused = { error: true, out: { error: "no_edge" } };
  expect(await call(token, "send", card("2"))).toMatchObject(refused);
}, 20_000);

test("without --aud a persona token is one for /mcp, and no board takes it", async () => {
  const { token } = await mint("writer");
  expect(await status("/mcp", token)).toBe(200);
  expect(await status(`/boards/${board}/mcp`, token)).toBe(401);
}, 20_000);
