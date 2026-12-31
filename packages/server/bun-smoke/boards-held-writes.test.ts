// Held board writes, from an agent's send to the operator's decision in the browser and back, on a
// server booted from its config file as a managed review deployment. The browser signs in, enrols its
// passkey and decides over HTTP, and the server checks all of it itself.
//
// Stand-ins: the authenticator is software; the ownership of the vault, which the deployment gets
// from a native Linux lease, always holds; and the TLS proxy is only the host name it passes on.
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpAgent } from "@the-40-thieves/caravanserai-conformance/driver";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { hashPassword } from "../src/auth/as-password";
import { type BoardDecisionRecord, listBoardDecisions } from "../src/auth/board-approvals";
import { boardResources } from "../src/auth/resource-set";
import { runAuthAsScopes } from "../src/cli/commands/auth-as-scopes";
import { run_board } from "../src/cli/commands/board";
import { resolveServeConfig } from "../src/cli/resolve-config";
import { openConfiguredDatabase } from "../src/db/open";
import { assertManagedReviewConfig } from "../src/runtime/managed-review-config";
import { installManagedWriteOwnership } from "../src/vault/managed-write-ownership";
import { VaultRegistry } from "../src/vault/registry";
import { get, Jar, login, type OperatorFixture, PASSWORD, post } from "../test/as-operator-harness";
import { attributeOf, enrolPasskey, postJson, sendJson } from "../test/passkey-browser";
import type { RequestOptions } from "../test/webauthn-authenticator";
import {
  askConsent,
  type Booted,
  boot,
  browserAt,
  claim,
  httpOnly,
  ORIGIN,
  withAs,
} from "./boards-boot";

const BOARD = "01J0000000000000000000000H";
const RESOURCE = `${ORIGIN}/mcp`;
const NOTES = "/oauth/review";
const BOARDS = "/oauth/review/board";
const WRITER = ["read:notes", "write:notes"];
/** The board's folder. The hardened profile opens only what is listed, and a board needs the folder
 *  itself as well as what is in it. */
const FOLDER = ["coord", "coord/**"];

const temp = (name: string) =>
  realpathSync.native(mkdtempSync(join(tmpdir(), `reliquary-boards-held-${name}-`)));
const remove = (dir: string) =>
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

/** One vault for the whole file: a process owns one vault, until it ends. */
let vault = "";
let passwordHash = "";
beforeAll(async () => {
  vault = temp("vault");
  passwordHash = await hashPassword(PASSWORD);
  const { root } = new VaultRegistry([{ id: "managed", path: vault }]).resolve("managed");
  installManagedWriteOwnership(root, () => true);
});
afterAll(() => remove(vault));

let dir = "";
let configPath = "";
let booted: Booted | undefined;
beforeEach(() => {
  token = undefined;
  dir = temp("server");
  configPath = join(dir, "config.json");
});
afterEach(async () => {
  await stop();
  remove(dir);
});

async function stop(): Promise<void> {
  await booted?.wiring.close();
  booted = undefined;
}

interface Site {
  /** False: an ordinary server, without the deployment marker. */
  managed?: boolean;
  /** False: no `boards` section. */
  boards?: boolean;
  /** The scopes of the agent's persona. */
  scopes?: string[];
}

/** Writes the config file and starts the server from it, over what an earlier start left. */
async function start({ managed = true, boards = true, scopes = WRITER }: Site = {}) {
  await stop();
  const raw = {
    securityProfile: "hardened",
    cacheDir: join(dir, "cache"),
    vaults: [{ id: "managed", path: vault, mode: "headless" }],
    acl: { readPaths: FOLDER, writePaths: FOLDER },
    auth: {
      mode: "jwt",
      requireJti: true,
      resource: RESOURCE,
      as: withAs,
    },
    transports: await httpOnly(),
    toolVisibility: { disabled: ["add_vault", "session_rerun"] },
    ...(boards
      ? {
          personas: { writer: { vaults: ["managed"], scopes, agent: "codex@cave" } },
          boards: {
            hosted: [{ id: BOARD, vault: "managed", folder: "coord", approval: ["card.create"] }],
          },
        }
      : {}),
  };
  writeFileSync(configPath, JSON.stringify(raw));
  const config = resolveServeConfig(configPath);
  // The deployment's own check of its config, at the directories it fixes.
  const [only] = config.vaults;
  const vaults = [{ ...only, path: "/data/vault" }] as ServerConfig["vaults"];
  assertManagedReviewConfig({ ...config, cacheDir: "/data/cache", vaults }, "1");
  await claim(config, passwordHash);
  booted = await boot(config, managed);
  return { browser: browserAt(booted.at), at: booted.at };
}

/** Runs a command of the operator's shell and drops what it prints. */
async function quietly(command: () => Promise<void>): Promise<void> {
  const out = spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await command();
  } finally {
    out.mockRestore();
  }
}

/** `reliquary-tc auth as scopes set --user operator --scopes ...` */
const allow = (...scopes: string[]) =>
  quietly(() =>
    runAuthAsScopes({ kind: "auth", sub: "as-scopes-set", user: "operator", scopes, configPath }),
  );

/** The operator signs in, allowed to decide board writes and with a passkey. */
async function operator(browser: OperatorFixture) {
  await allow("*", "admin:board");
  const jar = new Jar();
  await login(browser, jar);
  return { jar, passkey: await enrolPasskey(browser, jar) };
}
type Operator = Awaited<ReturnType<typeof operator>>;

/** The agent's access token, issued by the server's authorization server; good across restarts. */
let token: string | undefined;
async function agentToken(at: string, scopes = WRITER): Promise<string> {
  if (token === undefined) {
    const { home } = boardResources(RESOURCE, BOARD);
    const asked = await askConsent(browserAt(at), new Jar(), home, scopes);
    token = (await asked.redeem(await asked.approve("writer"))).access_token;
  }
  return token;
}

/** The agent sends the write that creates card `n`: the same bytes every time. */
async function send(at: string, n = 1) {
  const agent = await mcpAgent(new URL(`${at}/boards/${BOARD}/mcp`), await agentToken(at));
  try {
    const envelope = {
      v: 1,
      board: BOARD,
      message_id: `01J00000000000000000000M0${n}`,
      recipient: "@board",
      kind: "card.create",
      card: { id: `01J00000000000000000000C0${n}` },
      payload: { title: `Card ${n}` },
    };
    return await agent.call("send", { envelope });
  } finally {
    await agent.close();
  }
}

const refused = (error: string) => ({ error: true, out: { error } });

/** Sends card `n`, which the board has to hold; the reference of the hold. */
async function held(at: string, n = 1): Promise<string> {
  const answer = await send(at, n);
  expect(answer).toMatchObject(refused("approval_pending"));
  const ref = /sha256:[0-9a-f]{64}/.exec(JSON.stringify(answer.out))?.[0];
  if (ref === undefined) throw new Error(`no reference in ${JSON.stringify(answer.out)}`);
  return ref;
}

/** How many receipts the board has written. */
function receipts(): number {
  const db = new Database(join(dir, "cache", "boards", `${BOARD}.sqlite`), { readonly: true });
  try {
    return (db.query("SELECT COUNT(*) AS n FROM receipts").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

/** Every recorded decision, read on a connection of its own. */
async function decisions(): Promise<BoardDecisionRecord[]> {
  const options = { readonly: true };
  const db = await openConfiguredDatabase(resolveServeConfig(configPath), "auth.db", options);
  try {
    return listBoardDecisions(db);
  } finally {
    db.close?.();
  }
}

/** The form that opens the hold `ref` on the list, with its token; undefined when there is none. */
async function formOf(browser: OperatorFixture, jar: Jar, ref: string) {
  const { text } = await get(browser, BOARDS, jar);
  const form = text.split("<form").find((part) => part.includes(`value="${ref}"`));
  const csrf = /name="csrf" value="([^"]+)"/.exec(form ?? "")?.[1];
  return csrf === undefined ? undefined : { ref, csrf };
}

type Choice = "approve" | "decline";

/** What the page of the hold sends for one step of a decision. */
const step = (page: string, ref: string, choice: Choice, stage: "options" | "finish") => ({
  path: `${BOARDS}/${choice}/${stage}`,
  headers: {
    "x-review-handle": ref,
    "x-review-csrf": attributeOf(page, "review-decision", `data-${choice}-${stage}`),
  },
});

/** Opens the hold `ref` from the list; the page with its decision controls. */
async function open(browser: OperatorFixture, jar: Jar, ref: string): Promise<string> {
  const form = await formOf(browser, jar, ref);
  if (form === undefined) throw new Error(`${ref} cannot be opened from the list`);
  const page = await post(browser, `${BOARDS}/present`, form, jar);
  expect(page.res.status).toBe(200);
  return page.text;
}

/** The operator opens the hold and decides it with the passkey. */
async function decide(browser: OperatorFixture, by: Operator, ref: string, choice: Choice) {
  const page = await open(browser, by.jar, ref);
  expect(page).toContain("Card 1");
  const options = step(page, ref, choice, "options");
  const asked = await postJson(browser, by.jar, options.path, options.headers, {});
  const response = by.passkey.assert(asked as RequestOptions);
  const finish = step(page, ref, choice, "finish");
  return postJson(browser, by.jar, finish.path, finish.headers, { response });
}

test("a held write has a reference and no receipt, and the review page links to it", async () => {
  const { browser, at } = await start();
  const before = receipts();
  const ref = await held(at);
  expect(receipts()).toBe(before);

  const { jar } = await operator(browser);
  const inbox = await get(browser, NOTES, jar);
  expect(inbox.res.status).toBe(200);
  expect(inbox.text).toContain(`<a href="${BOARDS}">Held board writes</a>`);
  const list = await get(browser, BOARDS, jar);
  expect(list.res.status).toBe(200);
  expect(list.text).toContain("card.create from codex@cave");
  expect(list.text).toContain(ref);
}, 30_000);

test("approved in the browser, the identical send is accepted once", async () => {
  const { browser, at } = await start();
  const before = receipts();
  const ref = await held(at);
  const by = await operator(browser);
  expect(await decide(browser, by, ref, "approve")).toEqual({ state: "approved" });
  expect(await decisions()).toMatchObject([
    { ref, decision: "allow", how: "browser", usedAt: null },
  ]);

  const accepted = await send(at);
  expect(accepted.error).toBe(false);
  // The board knows the write now, so sending it again gives the same receipt.
  expect(await send(at)).toEqual(accepted);
  expect(receipts()).toBe(before + 1);
  expect((await decisions())[0]?.usedAt).toBeNumber();
  // Another write is held on its own.
  expect(await held(at, 2)).not.toBe(ref);
}, 30_000);

test("declined in the browser, the identical send is refused", async () => {
  const { browser, at } = await start();
  const before = receipts();
  const ref = await held(at);
  const by = await operator(browser);
  expect(await decide(browser, by, ref, "decline")).toEqual({ state: "declined" });
  expect(await send(at)).toMatchObject(refused("approval_denied"));
  expect(receipts()).toBe(before);
}, 30_000);

test("a hold survives a restart, and so does its approval", async () => {
  const first = await start();
  const ref = await held(first.at);
  const by = await operator(first.browser);

  const second = await start();
  expect(await decide(second.browser, by, ref, "approve")).toEqual({ state: "approved" });

  const third = await start();
  expect(await send(third.at)).toMatchObject({ error: false });
}, 30_000);

test("decided with the command first, the list shows it and nothing opens it", async () => {
  const { browser, at } = await start();
  const ref = await held(at);
  const by = await operator(browser);
  // Both were loaded before the decision, so their tokens are good.
  const form = await formOf(browser, by.jar, ref);
  const page = await open(browser, by.jar, ref);
  await quietly(() => run_board({ kind: "board", sub: "approve", ref, configPath }));

  const list = await get(browser, BOARDS, by.jar);
  expect(list.text).toContain("card.create from codex@cave");
  expect(list.text).toMatch(/Approved <time /);
  expect(await formOf(browser, by.jar, ref)).toBeUndefined();
  expect((await post(browser, `${BOARDS}/present`, form ?? {}, by.jar)).res.status).toBe(404);
  const { path, headers } = step(page, ref, "decline", "options");
  expect((await sendJson(browser, by.jar, path, headers, {})).status).toBe(404);
  expect(await send(at)).toMatchObject({ error: false });
}, 30_000);

test("an approval stays unused when the persona has lost its write role", async () => {
  const { browser, at } = await start();
  const ref = await held(at);
  await decide(browser, await operator(browser), ref, "approve");

  const reader = await start({ scopes: ["read:notes"] });
  const before = receipts();
  expect(await send(reader.at)).toMatchObject(refused("no_edge"));
  expect(receipts()).toBe(before);
  expect(await decisions()).toMatchObject([{ ref, decision: "allow", usedAt: null }]);
}, 30_000);

test("only a signed-in account that names admin:board opens a hold, and only its passkey decides", async () => {
  const scopes = [...WRITER, "admin:board"];
  const { browser, at } = await start({ scopes });
  const bearer = { authorization: `Bearer ${await agentToken(at, scopes)}` };
  const ref = await held(at);
  const jar = new Jar();
  await login(browser, jar);
  const statuses = async (who: Jar, headers: Record<string, string> = {}) => [
    (await get(browser, BOARDS, who, headers)).res.status,
    (await post(browser, `${BOARDS}/present`, { ref, csrf: "a".repeat(43) }, who, { headers })).res
      .status,
  ];

  // An account without a bound may ask for every scope, and still may not decide.
  expect(await statuses(jar)).toEqual([404, 404]);
  expect((await get(browser, NOTES, jar)).text).not.toContain(BOARDS);
  await allow("*");
  expect(await statuses(jar)).toEqual([404, 404]);

  // Without a passkey the account may read the hold, and gets no options to decide it.
  await allow("*", "admin:board");
  const page = await open(browser, jar, ref);
  const { path, headers } = step(page, ref, "approve", "options");
  expect((await sendJson(browser, jar, path, headers, {})).status).toBe(404);

  // The page's own tokens do nothing for an agent's token, though its scopes name admin:board.
  await enrolPasskey(browser, jar);
  expect(await statuses(new Jar(), bearer)).toEqual([404, 404]);
  const asAgent = await sendJson(browser, new Jar(), path, { ...headers, ...bearer }, {});
  expect(asAgent.status).toBe(404);
  expect((await sendJson(browser, jar, path, headers, {})).status).toBe(200);

  // Taking the scope back ends it for a page that is already open.
  await allow("*");
  expect((await sendJson(browser, jar, path, headers, {})).status).toBe(404);
  expect(await decisions()).toEqual([]);
}, 30_000);

test.each([
  ["without a boards section", { boards: false }, 200],
  ["outside a managed review deployment", { managed: false }, 404],
])(
  "there is no page of held board writes %s",
  async (_where, site, notes) => {
    const { browser } = await start(site);
    const { jar } = await operator(browser);
    const inbox = await get(browser, NOTES, jar);
    expect(inbox.res.status).toBe(notes);
    expect(inbox.text).not.toContain(BOARDS);
    expect((await get(browser, BOARDS, jar)).res.status).toBe(404);
  },
  30_000,
);
