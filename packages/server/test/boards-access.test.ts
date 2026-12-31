// Hosted coordination boards: the config section, the boards' addresses, who may use a board and the
// edges a board grants (caravanserai design 0004, sections 2 to 4). Node-side: no board host runs
// here; bun-smoke/boards-host.test.ts drives the real one.
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it, vi } from "vitest";
import { FolderAcl } from "../src/acl";
import { buildBoardsVerifier, buildJwtVerifier } from "../src/auth/jwt-boot";
import {
  allBoardResources,
  allowedResources,
  boardResources,
  issuableResources,
  matchResource,
  namesABoard,
} from "../src/auth/resource-set";
import type { TokenVerifier, VerifiedIdentity } from "../src/auth/verifier";
import {
  type BoardCaller,
  type BoardEndpoint,
  boardEdges,
  boardRole,
  boardSignIn,
  type HostedBoard,
  memberAt,
  personaBoardAccess,
} from "../src/boards/access";
import { normalizeVaultPath } from "../src/vault/paths";
import {
  BOARD,
  call,
  fakeHost,
  HOME,
  hostedBoard,
  MCP,
  OTHER,
  R,
  routesOver,
  rpc,
  SECRET,
  token,
} from "./boards-harness";

const board = hostedBoard(BOARD, "team");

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

const inFolder = (folder: string) =>
  config({ boards: { hosted: [{ id: BOARD, vault: "team", folder }] } });

describe("boards config", () => {
  it("accepts a board on a configured vault under jwt with auth.resource", () => {
    expect(issues(config())).toEqual([]);
  });

  it("refuses boards without auth.resource or outside jwt", () => {
    expect(issues(config({}, { resource: undefined })).join()).toMatch(/auth.resource/);
    expect(issues(config({}, { mode: "none" })).join()).toMatch(/auth.mode "jwt"/);
  });

  it.each([
    "https://boards.test",
    "https://boards.test:8443/a/b",
    "http://localhost:3000/mcp",
    "http://127.0.0.1/mcp",
    "http://[::1]:3000",
  ])("accepts boards on the origin of auth.resource %s", (resource) => {
    expect(issues(config({}, { resource }))).toEqual([]);
  });

  it.each(["http://host.example/mcp", "http://127.0.0.2/mcp", "ftp://boards.test/mcp"])(
    "refuses boards on the origin of auth.resource %s, which is fine without boards",
    (resource) => {
      const [message, ...more] = issues(config({}, { resource }));
      expect(message).toMatch(/boards need auth\.resource to be an https URL/);
      expect(message).toContain(`"${resource}"`);
      expect(more).toEqual([]);
      expect(issues(config({ boards: undefined }, { resource }))).toEqual([]);
    },
  );

  it("says only that auth.resource is no URL when it is none", () => {
    expect(issues(config({}, { resource: "boards.test" })).join()).not.toMatch(/boards need/);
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

  it.each([
    ["/coord", /absolute paths/],
    ["\\coord", /absolute paths/],
    ["C:\\coord", /absolute paths/],
    ["..", /path traversal/],
    ["notes/../../coord", /path traversal/],
    ["coord\\..", /path traversal/],
    ["notes/aux", /Windows reserved name/],
  ])("refuses the folder %j, which no vault path can be", (folder, why) => {
    expect(() => normalizeVaultPath(folder)).toThrow();
    const found = ServerConfigSchema.safeParse(inFolder(folder)).error?.issues;
    expect(found).toEqual([
      expect.objectContaining({
        path: ["boards", "hosted", 0, "folder"],
        message: expect.stringMatching(why),
      }),
    ]);
  });

  it.each([".", "./", "coord", "notes/coord/", "./coord", "notes\\coord", "a..b"])(
    "accepts the folder %j",
    (folder) => {
      expect(() => normalizeVaultPath(folder)).not.toThrow();
      expect(issues(inFolder(folder))).toEqual([]);
    },
  );

  it.each([HOME, MCP, `${MCP}?x=1`, MCP.replace("boards.test", "BOARDS.test:443")])(
    "refuses a board at the vault endpoint's own address, auth.resource %s",
    (resource) => {
      const [message, ...more] = issues(config({}, { resource }));
      expect(message).toMatch(new RegExp(`auth\\.resource.*address of the board ${BOARD}`));
      expect(more).toEqual([]);
      // Fine for another board, and without boards.
      const other = { hosted: [{ id: OTHER, vault: "team", folder: "coord" }] };
      for (const boards of [other, undefined])
        expect(issues(config({ boards }, { resource }))).toEqual([]);
    },
  );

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

describe("board addresses", () => {
  it.each([R, "https://boards.test", "https://boards.test/a/b?x=1"])(
    "are on the origin of auth.resource %s, whatever its path",
    (resource) => {
      expect(boardResources(resource, BOARD)).toEqual({ home: HOME, mcp: MCP });
    },
  );

  it("of configured boards are issued by the AS, and are never the vault endpoint's", () => {
    const both = [HOME, MCP];
    expect(allBoardResources(R, [BOARD, OTHER])).toEqual([
      ...both,
      ...both.map((url) => url.replace(BOARD, OTHER)),
    ]);
    expect(issuableResources(R, [BOARD])).toEqual([...allowedResources(R), ...both]);
    expect(issuableResources(R, [])).toEqual(allowedResources(R));
    for (const url of both) {
      expect(allowedResources(R)).not.toContain(url);
      expect(matchResource(url, R, [BOARD])).toBe(url);
      expect(matchResource(`${url}/`, R, [BOARD])).toBe(url);
      expect(matchResource(url, R, [OTHER])).toBeUndefined();
    }
  });

  it.each([
    "https://boards.test/boards",
    "https://boards.test/boards/mcp",
    `${R}/boards`,
    `${MCP}/mcp`,
    `${HOME}/a2a`,
    HOME.replace(BOARD, BOARD.toLowerCase()),
    HOME.replace("boards.test", "elsewhere.test"),
    HOME.replace("https:", "http:"),
    "reliquary",
  ])("do not include %s", (url) => {
    expect(matchResource(url, R, [BOARD])).toBeUndefined();
    expect(namesABoard(R, url)).toBe(false);
  });

  it("are recognised for a board that is not configured", () => {
    for (const url of allBoardResources(R, [OTHER])) expect(namesABoard(R, url)).toBe(true);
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

  describe("under a folder rule that asks for a scope", () => {
    const ruled = (rules: { glob: string; scopes: string[] }[], defaultScopes: string[] = []) => {
      const acl = new FolderAcl({ readOnly: false, defaultScopes, rules });
      return () => acl;
    };
    const cleared = { ...personas.writer, scopes: [...personas.writer.scopes, "read:ops"] };

    it.each(["coord/**", "coord/*", "coord"])("needs the scope a rule on %s names", (glob) => {
      const acl = ruled([{ glob, scopes: ["read:ops"] }]);
      expect(boardRole(personas.writer, board, acl)).toBe("none");
      expect(boardRole(cleared, board, acl)).toBe("write");
    });

    it("needs the vault's default scopes where no rule matches", () => {
      const acl = ruled([], ["read:ops"]);
      expect(boardRole(personas.writer, board, acl)).toBe("none");
      expect(boardRole(cleared, board, acl)).toBe("write");
    });

    it.each(["coord/", "./coord"])("finds the rule for a board folder written %s", (folder) => {
      const acl = ruled([{ glob: "coord/**", scopes: ["read:ops"] }]);
      expect(boardRole(personas.writer, { ...board, folder }, acl)).toBe("none");
    });

    it("judges the scopes a token kept, not the persona's", () => {
      const acl = ruled([{ glob: "coord/**", scopes: ["read:ops"] }]);
      expect(boardRole(cleared, board, acl, ["read:notes", "write:notes"])).toBe("none");
    });

    it("gives a persona without the scope no edges, and nobody an edge to it", () => {
      const acl = ruled([{ glob: "coord/**", scopes: ["read:ops"] }]);
      const rows = boardEdges(board, { cleared, narrow: personas.narrow }, acl);
      expect(rows).toEqual([{ subject: "codex@cave", action: "send:*", resource: "@board" }]);
    });

    it("leaves a board outside the rule alone", () => {
      const acl = ruled([{ glob: "secret/**", scopes: ["read:ops"] }]);
      expect(boardRole(personas.writer, board, acl)).toBe("write");
    });
  });

  it("lets writers use @board, and message and name members, narrowed by board.to; readers get no rows", () => {
    expect(boardEdges(board, personas, aclFor)).toEqual([
      { subject: "codex@cave", action: "send:*", resource: "@board" },
      { subject: "codex@cave", action: "send:message", resource: "claude@cave" },
      { subject: "codex@cave", action: "send:card.notify", resource: "claude@cave" },
      { subject: "codex@cave", action: "send:message", resource: "watcher@cave" },
      { subject: "codex@cave", action: "send:card.notify", resource: "watcher@cave" },
      { subject: "claude@cave", action: "send:*", resource: "@board" },
      { subject: "claude@cave", action: "send:message", resource: "codex@cave" },
      { subject: "claude@cave", action: "send:card.notify", resource: "codex@cave" },
    ]);
  });
});

describe("a board token at the vault endpoint", () => {
  /** What the verifier `/mcp` uses makes of a token for `aud`: its persona, or the refusal. */
  const atVault = async (
    aud: string | string[] | null,
    auth: Record<string, unknown> = {},
    hosted = [BOARD],
  ) => {
    const boards =
      hosted.length > 0 ? { hosted: hosted.map((id) => hostedBoard(id, "team")) } : undefined;
    const parsed = ServerConfigSchema.parse(config({ boards }, auth));
    const verifier = buildJwtVerifier(parsed.auth, undefined, undefined, hosted);
    try {
      return (await verifier?.verify(await token({ persona: "writer" }, aud)))?.persona;
    } catch (e) {
      return (e as { reason?: string }).reason;
    }
  };

  describe.each([
    ["home", HOME],
    ["MCP endpoint", MCP],
    ["home of a board that is not configured", HOME.replace(BOARD, OTHER)],
  ])("for a board's %s", (_what, url) => {
    it("is refused when a shared secret binds no audience", async () => {
      expect(await atVault(url)).toBe("audience_mismatch");
      expect(await atVault([url, "https://elsewhere.test/mcp"])).toBe("audience_mismatch");
    });

    it("is accepted when it names the vault endpoint as well", async () => {
      expect(await atVault([R, url])).toBe("writer");
      expect(await atVault(["reliquary", url], { audience: "reliquary" })).toBe("writer");
    });
  });

  it.each([HOME, MCP])("is refused when auth.audience lists its address %s", async (url) => {
    expect(await atVault(url, { audience: [R, url] })).toBe("audience_mismatch");
    expect(await atVault(url, { audience: url })).toBe("audience_mismatch");
  });

  // The address of a board that is not hosted here, or of none.
  describe.each([HOME, MCP])("whose own address is %s", (own) => {
    it.each([
      ["with another board", [OTHER]],
      ["without boards", []],
    ])("does not refuse its own tokens, %s", async (_what, hosted) => {
      const external = { authorizationServers: ["https://as.test"] };
      for (const auth of [
        { resource: own },
        { resource: own, ...external },
        { audience: own },
        { audience: [R, own] },
      ]) {
        expect(await atVault(own, auth, hosted), JSON.stringify(auth)).toBe("writer");
      }
      const board = HOME.replace(BOARD, OTHER);
      expect(await atVault(board, { resource: own }, hosted)).toBe("audience_mismatch");
    });
  });

  it.each([HOME, MCP])("leaves sign-in to a vault endpoint at %s to the vault", (own) => {
    const elsewhere = [hostedBoard(OTHER, "team")];
    const { personasAt } = boardSignIn(own, personas, elsewhere, aclFor);
    expect(personasAt(own, ["*"])).toBeUndefined();
    const gone = HOME.replace(BOARD, "01J0000000000000000000000C");
    expect(personasAt(gone, ["*"])).toEqual({});
  });

  it("changes nothing for tokens that name no board", async () => {
    expect(await atVault(null)).toBe("writer");
    expect(await atVault(R)).toBe("writer");
    expect(await atVault("https://elsewhere.test/mcp")).toBe("writer");
  });
});

describe("persona board access", () => {
  const parsed = ServerConfigSchema.parse(config());
  const verifier = buildBoardsVerifier(parsed.auth, allBoardResources(R, [BOARD]));
  if (verifier === null) throw new Error("no verifier");
  const hosted = parsed.boards?.hosted ?? [];
  const refused = vi.fn();
  const access = personaBoardAccess(verifier, R, parsed.personas, hosted, aclFor, refused);
  const callerOf = (bearer: string, endpoint: BoardEndpoint = "mcp", on = BOARD) =>
    access.caller(bearer, { board: on, endpoint });

  it("speaks as the persona's configured agent, whatever the token claims", async () => {
    const caller = await callerOf(await token({ persona: "writer", agent: "claude@cave" }));
    expect(caller).toMatchObject({ agent: "codex@cave", persona: "writer" });
    expect(caller && access.member(caller, BOARD)).toBe(true);
    expect(caller && access.member(caller, OTHER)).toBe(false);
  });

  it("says when the token expires", async () => {
    const exp = Math.floor(Date.now() / 1000) + 300;
    const caller = await callerOf(await token({ persona: "writer", exp }));
    expect(caller?.expiresAt).toBe(exp);
  });

  it("refuses a token without a persona, a persona without an agent, and an unknown persona", async () => {
    expect(await callerOf(await token({ scope: "read:notes write:notes" }))).toBeUndefined();
    expect(await callerOf(await token({ persona: "noAgent" }))).toBeUndefined();
    expect(await callerOf(await token({ persona: "ghost" }))).toBeUndefined();
  });

  it("refuses a token minted for the vault endpoint, or for a board that is not configured", async () => {
    for (const aud of [R, ...allBoardResources(R, [OTHER])])
      for (const on of [BOARD, OTHER])
        expect(await callerOf(await token({ persona: "writer" }, aud), "mcp", on)).toBeUndefined();
  });

  it("takes a token at the endpoints its address is good at", async () => {
    const taken = async (aud: string) => {
      const bearer = await token({ persona: "writer" }, aud);
      const asked: [BoardEndpoint, string][] = [
        ["mcp", BOARD],
        ["home", BOARD],
        ["mcp", OTHER],
        ["home", OTHER],
      ];
      return Promise.all(asked.map(async ([at, on]) => !!(await callerOf(bearer, at, on))));
    };
    expect(await taken(MCP)).toEqual([true, false, false, false]);
    expect(await taken(HOME)).toEqual([true, true, false, false]);
  });

  it.each<[string, Record<string, unknown>, string | undefined, string]>([
    ["is for the vault endpoint", { persona: "writer" }, R, "audience_mismatch"],
    ["is for the MCP endpoint only", { persona: "writer" }, MCP, "audience_mismatch"],
    ["has expired", { persona: "writer", exp: 1 }, HOME, "token_expired"],
    ["names no persona", {}, HOME, "persona_denied"],
    ["names an unknown persona", { persona: "ghost" }, HOME, "persona_denied"],
    ["names a persona without an agent", { persona: "noAgent" }, HOME, "persona_denied"],
    ["names a persona without a role there", { persona: "elsewhere" }, HOME, "persona_denied"],
  ])("tells the operator why it refuses a token that %s", async (_what, claims, aud, reason) => {
    refused.mockClear();
    const bearer = await token({ sub: "someone", ...claims }, aud);
    expect(await memberAt(access, bearer, BOARD, "home")).toBeUndefined();
    expect(refused.mock.calls).toEqual([[expect.objectContaining({ reason, caller: "someone" })]]);
  });

  it("admits a read-only persona as a member with no edges", async () => {
    const caller = await callerOf(await token({ persona: "reader" }));
    expect(caller && access.member(caller, BOARD)).toBe(true);
  });

  it("refuses a persona of another vault", async () => {
    const caller = await callerOf(await token({ persona: "elsewhere" }));
    expect(caller === undefined || !access.member(caller, BOARD)).toBe(true);
  });
});

describe("board MCP failures", () => {
  /** What the endpoint reports for one `ready` call whose token check or host fails. */
  const reported = async (caller: () => Promise<BoardCaller>) => {
    const during: string[] = [];
    const host = fakeHost({ ready: () => Promise.reject(new Error("store unavailable")) });
    const access = { caller, member: () => true, mayWrite: () => true };
    const routes = routesOver(host, access, { onError: (_error, what) => during.push(what) });
    await routes(rpc(`/boards/${BOARD}/mcp`, "t", call("ready", { board: BOARD })));
    return during;
  };

  it("tells a failed tool call from a failed token check", async () => {
    const caller = () => Promise.resolve({ agent: "codex@cave", persona: "writer" });
    expect(await reported(caller)).toEqual(["mcp call"]);
    expect(await reported(() => Promise.reject(new Error("no keys")))).toEqual(["mcp token check"]);
  });
});

describe("what one token may do over the board MCP endpoint", () => {
  const vaults = ["team", "ops"];
  const both = { vaults, scopes: ["read:notes", "write:notes"], agent: "codex@cave" };
  const hosted: HostedBoard[] = [board, hostedBoard(OTHER, "ops")];
  const as = { keyPurpose: "as", persona: "both", vault: "team" } as const;
  const READ = ["read:notes"];
  const WRITE = ["read:notes", "write:notes"];

  /** What the board's `whoami` knows of the agent: the edges of a persona that may write. */
  const WHO = {
    agent: "codex@cave",
    board: BOARD,
    inbox: { cursor: 3, waiting: 1 },
    edges: [{ action: "send:*", resource: "@board" }],
    complete: false,
  };

  /** Tool calls as one request to the MCP endpoint of board `on` with a token for that board, verified
   *  as `id`: the status, each call's output, the kinds that reached the board, and the reads that did
   *  with their arguments. `whoami` is the host's answer to that call. */
  const exchange = async (
    id: Partial<VerifiedIdentity>,
    calls: [string, object][],
    { whoami = { ok: WHO }, on = BOARD }: { whoami?: object; on?: string } = {},
  ) => {
    const sent: unknown[] = [];
    const asked: unknown[][] = [];
    const read =
      (name: string, answer: object = { ok: {} }) =>
      (...args: unknown[]) => {
        asked.push([name, ...args]);
        return Promise.resolve(answer);
      };
    const host = fakeHost({
      send: (_agent: string, envelope: { kind?: unknown }) => {
        sent.push(envelope.kind);
        return Promise.resolve({ ok: { receipt: "{}" } });
      },
      ready: read("ready"),
      inbox: read("inbox"),
      ack: read("ack"),
      getCard: read("getCard"),
      listCards: read("listCards"),
      whoami: read("whoami", whoami),
    });
    const verified = { caller: "someone", scopes: new Set(), ...id } as VerifiedIdentity;
    const verifier: TokenVerifier = { verify: () => Promise.resolve(verified) };
    const access = personaBoardAccess(verifier, R, { both }, hosted, () => acls.team);
    const messages = calls.map(([name, args], i) => call(name, args, i));
    const bearer = await token({}, HOME.replace(BOARD, on));
    const res = await routesOver(
      host,
      access,
    )(rpc(`/boards/${on}/mcp`, bearer, messages.length === 1 ? messages[0] : messages));
    const body = (await res?.json()) as Reply | Reply[];
    const out = [body].flat().map((r) => r.result?.structuredContent);
    return { status: res?.status, out, sent, asked };
  };
  type Reply = { result?: { structuredContent?: { error?: string } } };

  /** `exchange`, as each call's refusal code (undefined when it was let through). */
  const callingOn = async (
    on: string,
    id: Partial<VerifiedIdentity>,
    ...calls: [string, object][]
  ) => {
    const { status, out, sent } = await exchange(id, calls, { on });
    return { status, refused: out.map((o) => o?.error), sent };
  };
  const calling = (id: Partial<VerifiedIdentity>, ...calls: [string, object][]) =>
    callingOn(BOARD, id, ...calls);

  const card = { board: BOARD, message_id: "m", card_id: "c", generation: 1 };
  const envelope = { board: BOARD, kind: "message" };
  const writes: [string, object][] = [
    ["send", { envelope }],
    ["claim", card],
    ["heartbeat", { board: BOARD, message_id: "m", card_id: "c", lease_epoch: 1 }],
    ["transition", { ...card, to: "completed" }],
    ["link", { ...card, prerequisite: "d" }],
  ];
  const reads: [string, object][] = [
    ["ready", { board: BOARD }],
    ["inbox", { board: BOARD }],
    ["ack", { board: BOARD, epoch: "e", through: 0 }],
    ["get_card", { board: BOARD, card_id: "c" }],
    ["list_cards", { board: BOARD }],
    ["whoami", { board: BOARD }],
  ];

  it.each(writes)("refuses %s with an AS token narrowed to reading", async (name, args) => {
    const got = await calling({ ...as, scopes: new Set(READ) }, [name, args]);
    expect(got).toEqual({ status: 200, refused: ["no_edge"], sent: [] });
  });

  it("refuses an envelope given as text, too", async () => {
    const text = JSON.stringify(envelope);
    const got = await calling({ ...as, scopes: new Set(READ) }, ["send", { envelope: text }]);
    expect(got).toEqual({ status: 200, refused: ["no_edge"], sent: [] });
  });

  it("lets a token narrowed to reading read, and refuses only the write in a batch", async () => {
    const got = await calling({ ...as, scopes: new Set(READ) }, ...reads, ["claim", card]);
    const refused = [...reads.map(() => undefined), "no_edge"];
    expect(got).toEqual({ status: 200, refused, sent: [] });
  });

  it("hands every read to the board with all its arguments", async () => {
    const page = { role: "owner", state: "submitted", after: "b", limit: 5 };
    const { asked } = await exchange({ ...as, scopes: new Set(READ) }, [
      ["ready", { board: BOARD, limit: 2 }],
      ["inbox", { board: BOARD, limit: 3, wait_ms: 40, seen: 7 }],
      ["ack", { board: BOARD, epoch: "e", through: 4 }],
      ["get_card", { board: BOARD, card_id: "c" }],
      ["list_cards", { board: BOARD, ...page }],
      ["whoami", { board: BOARD }],
    ]);
    const wait = expect.objectContaining({ ms: 40, seen: 7, signal: expect.any(AbortSignal) });
    expect(asked).toEqual([
      ["ready", BOARD, "codex@cave", 2],
      ["inbox", BOARD, "codex@cave", 3, wait],
      ["ack", BOARD, "codex@cave", "e", 4],
      ["getCard", BOARD, "codex@cave", "c"],
      ["listCards", BOARD, "codex@cave", page],
      ["whoami", BOARD, "codex@cave"],
    ]);
  });

  it("lists no edges in whoami for a token narrowed to reading, and leaves the rest", async () => {
    const who: [string, object][] = [["whoami", { board: BOARD }]];
    const reader = await exchange({ ...as, scopes: new Set(READ) }, who);
    expect(reader.out).toEqual([{ ...WHO, edges: [], complete: true }]);
    const writer = await exchange({ ...as, scopes: new Set(WRITE) }, who);
    expect(writer.out).toEqual([WHO]);
  });

  it("passes on a refusal of whoami as it is", async () => {
    const limited = { error: "rate_limited", message: "slow down" };
    const got = await exchange({ ...as, scopes: new Set(READ) }, [["whoami", { board: BOARD }]], {
      whoami: { ...limited, status: 429 },
    });
    expect(got.out).toEqual([expect.objectContaining(limited)]);
    expect(got.out[0]).not.toHaveProperty("edges");
  });

  it("lets every write through for an AS token that kept the write scope", async () => {
    const got = await calling({ ...as, scopes: new Set(WRITE) }, ...writes);
    expect(got.refused).toEqual(writes.map(() => undefined));
    expect(got.sent).toHaveLength(writes.length);
  });

  it("gives a hand-minted persona token the persona's scopes, as /mcp does", async () => {
    const got = await calling({ persona: "both", scopes: new Set(READ) }, ["claim", card]);
    expect(got).toEqual({ status: 200, refused: [undefined], sent: ["card.claim"] });
  });

  it("refuses an AS token whose scopes share nothing with the board's", async () => {
    const got = await calling({ ...as, scopes: new Set(["read:docs"]) }, ["ready", card]);
    expect(got.status).toBe(401);
  });

  it.each([
    ["an AS token", { ...as, scopes: new Set(WRITE) }],
    ["a hand-minted token", { persona: "both", vault: "team" }],
  ])("keeps %s bound to one vault off another vault's board", async (_name, id) => {
    expect((await calling(id, ["ready", { board: BOARD }])).status).toBe(200);
    expect((await callingOn(OTHER, id, ["ready", { board: OTHER }])).status).toBe(401);
    const other = { ...envelope, board: OTHER };
    const sent = await callingOn(OTHER, id, ["send", { envelope: other }]);
    expect(sent).toMatchObject({ status: 401, sent: [] });
  });

  it("refuses a call that names another board than the address, also one the token may use", async () => {
    const other = { ...envelope, board: OTHER };
    const calls: [string, object][] = [
      ["ready", { board: OTHER }],
      ["send", { envelope: other }],
      ["send", { envelope: JSON.stringify(other) }],
    ];
    const got = await calling({ persona: "both" }, ...calls);
    expect(got).toEqual({ status: 200, refused: calls.map(() => "wrong_board"), sent: [] });
  });

  it("lets a token that names no vault use a board of any of its persona's vaults", async () => {
    const got = await callingOn(OTHER, { persona: "both" }, ["ready", { board: OTHER }]);
    expect(got).toMatchObject({ status: 200, refused: [undefined] });
  });
});
