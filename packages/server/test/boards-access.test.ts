// Hosted coordination boards: the config section, the boards resource, who may use a board and the
// edges a board grants (caravanserai design 0004, sections 2 to 4). Node-side: no board host runs
// here; bun-smoke/boards-host.test.ts drives the real one.
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import { FolderAcl } from "../src/acl";
import { buildJwtVerifier } from "../src/auth/jwt-boot";
import {
  allowedResources,
  boardsResource,
  issuableResources,
  matchResource,
} from "../src/auth/resource-set";
import { boardEdges, boardRole, type HostedBoard, personaBoardAccess } from "../src/boards/access";
import { type BoardRoutesOptions, boardRoutes, namedBoards } from "../src/boards/routes";

const SECRET = "s".repeat(48);
const R = "https://boards.test/mcp";
const RB = "https://boards.test/mcp/boards";
const BOARD = "01J0000000000000000000000A";
const OTHER = "01J0000000000000000000000B";

const board: HostedBoard = { id: BOARD, vault: "team", folder: "coord", approval: [], peers: [] };

// The team vault lets writers into coord/ and nobody into secret/.
const acls: Record<string, FolderAcl> = {
  team: new FolderAcl({
    readOnly: false,
    defaultScopes: [],
    rules: [],
    writePaths: ["coord/**", "coord"],
    readPaths: ["coord/**", "coord"],
  }),
};
const aclFor = (vault: string) => acls[vault];

const personas = {
  writer: { vaults: ["team"], scopes: ["read:notes", "write:notes"], agent: "codex@cave" },
  narrow: {
    vaults: ["team"],
    scopes: ["read:notes", "write:notes"],
    agent: "claude@cave",
    board: { to: ["codex@cave"] },
  },
  reader: { vaults: ["team"], scopes: ["read:notes"], agent: "watcher@cave" },
  noAgent: { vaults: ["team"], scopes: ["read:notes", "write:notes"] },
  elsewhere: { vaults: ["other"], scopes: ["read:notes", "write:notes"], agent: "far@cave" },
};

function config(extra: Record<string, unknown> = {}, auth: Record<string, unknown> = {}) {
  return {
    vaults: [
      { id: "team", path: "/tmp/team" },
      { id: "other", path: "/tmp/other" },
    ],
    auth: { mode: "jwt", jwtSecret: SECRET, resource: R, ...auth },
    personas,
    boards: { hosted: [{ id: BOARD, vault: "team", folder: "coord" }] },
    ...extra,
  };
}

const issues = (raw: unknown) => {
  const r = ServerConfigSchema.safeParse(raw);
  return r.success ? [] : r.error.issues.map((i) => i.message);
};

describe("boards config", () => {
  it("accepts a board on a configured vault under jwt with auth.resource", () => {
    expect(issues(config())).toEqual([]);
  });

  it("refuses boards without auth.resource or outside jwt", () => {
    expect(issues(config({}, { resource: undefined })).join()).toMatch(/auth.resource/);
    expect(issues(config({}, { mode: "none" })).join()).toMatch(/auth.mode "jwt"/);
  });

  it("refuses an unknown vault and a repeated id", () => {
    const twice = {
      hosted: [
        { id: BOARD, vault: "nope", folder: "a" },
        { id: BOARD, vault: "team", folder: "b" },
      ],
    };
    const found = issues(config({ boards: twice })).join("\n");
    expect(found).toMatch(/"nope" is not a configured vault/);
    expect(found).toMatch(/listed twice/);
  });

  it("refuses two personas speaking as one agent, and an agent id outside the grammar", () => {
    const shared = {
      ...personas,
      copy: { vaults: ["team"], scopes: ["read:notes"], agent: "codex@cave" },
    };
    expect(issues(config({ personas: shared })).join()).toMatch(/also personas\.writer\.agent/);
    const bad = { ...personas, at: { vaults: ["team"], scopes: ["read:notes"], agent: "@board" } };
    expect(issues(config({ personas: bad }))).not.toEqual([]);
  });
});

describe("boards resource", () => {
  it("is {auth.resource}/boards, issued by the AS but never accepted at /mcp", () => {
    expect(boardsResource(R)).toBe(RB);
    expect(issuableResources(R)).toContain(RB);
    expect(allowedResources(R)).not.toContain(RB);
    expect(matchResource(RB, R)).toBe(RB);
  });

  it("has no boards resource for an R without a path", () => {
    expect(boardsResource("https://boards.test")).toBeUndefined();
  });
});

describe("board roles and edges", () => {
  it("gives write, read or none from the persona's vault, agent, scopes and the folder ACL", () => {
    expect(boardRole(personas.writer, board, aclFor)).toBe("write");
    expect(boardRole(personas.reader, board, aclFor)).toBe("read");
    expect(boardRole(personas.noAgent, board, aclFor)).toBe("none");
    expect(boardRole(personas.elsewhere, board, aclFor)).toBe("none");
    expect(boardRole(personas.writer, { ...board, folder: "secret" }, aclFor)).toBe("none");
  });

  it("lets writers send to @board and message members, narrowed by board.to; readers get no rows", () => {
    const rows = boardEdges(board, personas, aclFor);
    expect(rows).toEqual(
      expect.arrayContaining([
        { subject: "codex@cave", action: "send:*", resource: "@board" },
        { subject: "codex@cave", action: "send:message", resource: "claude@cave" },
        { subject: "codex@cave", action: "send:message", resource: "watcher@cave" },
        { subject: "claude@cave", action: "send:*", resource: "@board" },
        { subject: "claude@cave", action: "send:message", resource: "codex@cave" },
      ]),
    );
    expect(rows).not.toContainEqual(expect.objectContaining({ subject: "watcher@cave" }));
    expect(rows).not.toContainEqual(
      expect.objectContaining({ subject: "claude@cave", resource: "watcher@cave" }),
    );
    expect(rows.some((r) => r.subject === "far@cave" || r.resource === "far@cave")).toBe(false);
  });
});

async function token(claims: Record<string, unknown>, aud = RB): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ aud, iat: now, exp: now + 600, sub: "someone", ...claims })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .sign(new TextEncoder().encode(SECRET));
}

describe("persona board access", () => {
  const parsed = ServerConfigSchema.parse(config());
  const verifier = buildJwtVerifier({ ...parsed.auth, audience: RB, resource: RB });
  if (verifier === null) throw new Error("no verifier");
  const access = personaBoardAccess(verifier, parsed.personas, parsed.boards?.hosted ?? [], aclFor);

  it("speaks as the persona's configured agent, whatever the token claims", async () => {
    const caller = await access.caller(await token({ persona: "writer", agent: "claude@cave" }));
    expect(caller).toMatchObject({ agent: "codex@cave", persona: "writer" });
    expect(caller && access.member(caller, BOARD)).toBe(true);
    expect(caller && access.member(caller, OTHER)).toBe(false);
  });

  it("says when the token expires", async () => {
    const exp = Math.floor(Date.now() / 1000) + 300;
    const caller = await access.caller(await token({ persona: "writer", exp }));
    expect(caller?.expiresAt).toBe(exp);
  });

  it("refuses a token without a persona, a persona without an agent, and an unknown persona", async () => {
    expect(await access.caller(await token({ scope: "read:notes write:notes" }))).toBeUndefined();
    expect(await access.caller(await token({ persona: "noAgent" }))).toBeUndefined();
    expect(await access.caller(await token({ persona: "ghost" }))).toBeUndefined();
  });

  it("refuses a token minted for the vault endpoint", async () => {
    expect(await access.caller(await token({ persona: "writer" }, R))).toBeUndefined();
  });

  it("admits a read-only persona as a member with no edges", async () => {
    const caller = await access.caller(await token({ persona: "reader" }));
    expect(caller && access.member(caller, BOARD)).toBe(true);
  });

  it("refuses a persona of another vault", async () => {
    const caller = await access.caller(await token({ persona: "elsewhere" }));
    expect(caller === undefined || !access.member(caller, BOARD)).toBe(true);
  });
});

describe("namedBoards", () => {
  const post = (body: unknown) =>
    new Request("http://x/boards/mcp", { method: "POST", body: JSON.stringify(body) });
  const call = (name: string, args: unknown) => ({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });

  it("reads arguments.board and a send envelope's board, in batches too", async () => {
    expect(await namedBoards(post(call("ready", { board: BOARD })))).toEqual([BOARD]);
    expect(await namedBoards(post(call("send", { envelope: { board: OTHER } })))).toEqual([OTHER]);
    expect(
      await namedBoards(post(call("send", { envelope: JSON.stringify({ board: OTHER }) }))),
    ).toEqual([OTHER]);
    expect(
      await namedBoards(
        post([
          call("inbox", { board: BOARD }),
          call("send", { board: BOARD, envelope: { board: OTHER } }),
        ]),
      ),
    ).toEqual([BOARD, BOARD, OTHER]);
  });

  it("names nothing for other methods or an unreadable body", async () => {
    expect(await namedBoards(post({ jsonrpc: "2.0", id: 1, method: "tools/list" }))).toEqual([]);
    expect(await namedBoards(new Request("http://x", { method: "POST", body: "{" }))).toEqual([]);
  });
});

describe("board MCP failures", () => {
  /** What the endpoint reports for one `ready` call whose token check or host fails. */
  const reported = async (caller: () => Promise<{ agent: string; persona: string }>) => {
    const during: string[] = [];
    const routes = boardRoutes({
      host: {
        ready: () => Promise.reject(new Error("store unavailable")),
      } as unknown as BoardRoutesOptions["host"],
      access: { caller, member: () => true },
      locator: (id) => `https://x/boards/${id}`,
      home: () => Promise.resolve(undefined),
      onError: (_error, what) => during.push(what),
    });
    await routes(
      new Request("http://x/boards/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer t",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "ready", arguments: { board: BOARD } },
        }),
      }),
    );
    return during;
  };

  it("tells a failed tool call from a failed token check", async () => {
    const caller = () => Promise.resolve({ agent: "codex@cave", persona: "writer" });
    expect(await reported(caller)).toEqual(["mcp call"]);
    expect(await reported(() => Promise.reject(new Error("no keys")))).toEqual(["mcp token check"]);
  });
});
