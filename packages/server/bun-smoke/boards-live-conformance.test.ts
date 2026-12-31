// The board package's live conformance run against a board that `startHttp` serves at `/boards/*`: the
// command an operator points at any caravanserai server, which knows this one only by its addresses
// and tokens. boards-host.test.ts has the suite with hooks inside the host.
//
// The run needs a policy with exactly the edges below, `send:assign` among them, which no persona
// gets. So the board has that policy and fixed test tokens here, in place of personas.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Report, runLive } from "@the-40-thieves/caravanserai-conformance/live";
import { standalonePolicy } from "@the-40-thieves/caravanserai-standalone/policy";
import { FolderAcl } from "../src/acl";
import type { BoardAccess } from "../src/boards/access";
import { openBoardHost, type StartedBoards } from "../src/boards/start";
import { openDatabase } from "../src/db/open";
import { provisionCacheDb } from "../src/db/provision";
import { ToolRegistry } from "../src/mcp/registry";
import { type HttpHandle, startHttp } from "../src/transports/http";

const LEAD = "cv-lead";
const WORKER = "cv-worker";
const REVIEWER = "cv-reviewer";

const edge = (subject: string, action: string, resource: string) => ({
  subject,
  action: `send:${action}`,
  resource,
});
/** The 26 rows of the conformance package's README, which its command looks for in `whoami`. The
 *  outsider has none. */
const EDGES = [
  edge(LEAD, "message", WORKER),
  edge(WORKER, "message", "*"),
  edge(LEAD, "assign", WORKER),
  edge(LEAD, "assign", REVIEWER),
  edge(REVIEWER, "assign", WORKER),
  ...[LEAD, WORKER, REVIEWER].flatMap((agent) =>
    ["create", "claim", "heartbeat", "transition", "link", "handoff"].map((kind) =>
      edge(agent, `card.${kind}`, "@board"),
    ),
  ),
  edge(LEAD, "card.notify", WORKER),
  edge(LEAD, "card.notify", REVIEWER),
  edge(WORKER, "card.notify", LEAD),
];

const TOKENS = {
  lead: "tok-cv-lead",
  worker: "tok-cv-worker",
  reviewer: "tok-cv-reviewer",
  outsider: "tok-cv-outsider",
  /** The worker's, good on the test board only. */
  restricted: "tok-cv-restricted",
  /** Names something that is no agent id. */
  badSubject: "tok-cv-bad-subject",
  /** Its check fails without deciding. */
  failing: "tok-cv-failing",
};
const UNAVAILABLE = "token check unavailable";
const AGENTS = new Map([
  [TOKENS.lead, LEAD],
  [TOKENS.worker, WORKER],
  [TOKENS.reviewer, REVIEWER],
  [TOKENS.outsider, "cv-outsider"],
  [TOKENS.restricted, WORKER],
  [TOKENS.badSubject, "Not An Agent"],
]);

const locator = (board: string) => `https://live.test/boards/${board}`;

/** The parts that a run with every token leaves open on a server that is right: they need code
 *  inside the server, or are no matter of this endpoint. The package's README lists them under "What
 *  it cannot check". It counts 12 items passed and 15 not checked with the four tokens a run needs;
 *  the other three tokens here complete item 1, so 13 and 14. */
const OPEN = [
  "6.revoked",
  "7.reentrant",
  "12.replayed",
  "12.stale-epoch",
  "12.expiry-alone",
  "14.tamper",
  "15.hold",
  "15.deny",
  "16.before-commit",
  "17.vectors",
  "18.frames",
  "19.peer-policy",
  "20.moved",
  "21.choice",
  "22.query",
  "24.other-codes",
  "25.incomplete",
];

const checksOf = (report: Report) => report.items.flatMap(({ checks }) => checks);

/** Whether this machine was too slow for one of the run's real leases of a second. Such a check says
 *  nothing about the server. */
const tooSlow = (report: Report) =>
  checksOf(report).some(
    (c) => c.kind === "not_reached" && c.reason?.includes("took too long for a lease"),
  );

describe("the live conformance run: a board mounted in reliquary-tc", () => {
  let dir = "";
  let boards: StartedBoards | undefined;
  let http: HttpHandle | undefined;
  /** The one board the restricted token is good on. */
  let tested = "";
  const errors: string[] = [];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "reliquary-boards-live-"));
    const access: BoardAccess = {
      caller(token) {
        if (token === TOKENS.failing) return Promise.reject(new Error(UNAVAILABLE));
        const agent = AGENTS.get(token);
        return Promise.resolve(agent === undefined ? undefined : { agent, persona: token });
      },
      member: ({ persona }, board) => persona !== TOKENS.restricted || board === tested,
      mayWrite: () => true,
    };
    boards = await openBoardHost({
      dir,
      policy: () => standalonePolicy({ edges: EDGES }),
      access,
      locator,
      onError: (error, during) => errors.push(`${during}: ${String(error)}`),
    });
    const db = await openDatabase(":memory:");
    provisionCacheDb(db);
    http = await startHttp({
      name: "reliquary-tc",
      version: "0.0.0-test",
      registry: new ToolRegistry({ rootResolver: () => undefined }),
      auth: { mode: "none" } as never,
      db,
      vaultId: "v1",
      acl: new FolderAcl({ readOnly: false, defaultScopes: [], rules: [] }),
      host: "127.0.0.1",
      port: 0,
      boards: {
        ids: [],
        scopes: () => [],
        personasAt: () => undefined,
        fetch: boards.fetch,
        websocket: boards.websocket,
      },
    });
  });

  afterAll(async () => {
    await http?.close();
    await boards?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** One run, on a board of its own: a second run on a board does not see its first receipt. */
  const live = async (): Promise<Report> => {
    if (boards === undefined || http === undefined) throw new Error("not started");
    const { board, key } = await boards.host.create();
    const other = await boards.host.create();
    tested = board;
    const base = `http://127.0.0.1:${http.port}/boards/${board}`;
    return runLive({
      board,
      key,
      home: locator(board),
      // The command takes the first address, and looks for the other two beside it.
      url: new URL(`${base}/mcp`),
      homeUrl: new URL(`${base}/home`),
      wakeUrl: new URL(`${base}/partyline/wake`),
      tokens: TOKENS,
      otherBoard: other.board,
      // A wake event is not lost here, only late on a busy machine.
      limits: { wakeMs: 30_000 },
    });
  };

  test("fails no item, and leaves open only what cannot be checked from outside", async () => {
    let report: Report;
    let runs = 0;
    do {
      report = await live();
      expect(report.run).toMatchObject({ complete: true, ended: null });
      expect(checksOf(report).filter((c) => c.status === "failed")).toEqual([]);
    } while (tooSlow(report) && ++runs < 3);
    const open = checksOf(report).filter((c) => c.status === "not_checked");
    expect(open.map((c) => c.id)).toEqual(OPEN);
    expect(report.counts).toEqual({ passed: 13, failed: 0, not_checked: 14 });
    expect(report.written.cards_left_open).toBe(0);
    // The failing token's check is all that went wrong inside the server.
    expect(errors.filter((e) => !e.includes(UNAVAILABLE))).toEqual([]);
  }, 240_000);
});
