// The paid path of the agent eval harness (eval/agent), tested without ever taking it: process
// spawning and HTTP are replaced by mocks that record every use, so "nothing leaves the process
// without the flag" is an assertion and not a reading of the code. No test here calls a model.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ARM_TOOLS } from "../eval/agent/arms";
import { parseRunConfig } from "../eval/agent/config";
import { makeFakeClient } from "../eval/agent/fake-client";
import {
  makeLiveClient,
  outcomeFromClient,
  resolveServerConfig,
  tapEnvFor,
  trialServerConfig,
} from "../eval/agent/live-client";
import { main } from "../eval/agent/run";
import { loadRecords } from "../eval/agent/store";
import { filterToolsList, gate, parseAllow, refusal } from "../eval/write-ergonomics/tap-proxy";
import { finalizeConfig, readConfigFile } from "../src/config/load";
import { makeTempDir, rmTemp } from "./tmp";

vi.mock("node:child_process", () => ({
  spawn: vi.fn(() => {
    throw new Error("spawn is not allowed in this test");
  }),
  spawnSync: vi.fn(() => {
    throw new Error("spawnSync is not allowed in this test");
  }),
}));
vi.mock("../../../scripts/lib/trusted-exec.mjs", () => ({
  trustedExecutable: (name: string) => `/trusted/bin/${name}`,
}));

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs.splice(0)) rmTemp(d);
});
const temp = (): string => {
  const d = makeTempDir("agent-eval-gate-");
  dirs.push(d);
  return d;
};

const fetchSpy = vi.fn(() => Promise.reject(new Error("fetch is not allowed in this test")));
beforeEach(() => {
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(spawn).mockClear();
  vi.mocked(spawnSync).mockClear();
  fetchSpy.mockClear();
});

const PLACEHOLDER = "placeholder-not-a-credential";
const RUN_CONFIG = {
  model: "claude-sonnet-test",
  arms: ["control", "grep", "graph"],
  primaryContrast: { metric: "success", arm: "graph", baseline: "grep" },
  maxTrialUsd: 0.25,
  minTasks: 2,
};
const TASKS = [
  { id: "a", question: "Which colour does note A name?", answer: { allOf: ["teal"] } },
  { id: "b", question: "Which colour does note B name?", answer: { allOf: ["amber"] } },
];

/** A scratch directory holding a run config, a task file and a server config with a cache dir. */
function scratch(): { dir: string; args: string[]; serverConfig: string } {
  const dir = temp();
  writeFileSync(join(dir, "run-config.json"), JSON.stringify(RUN_CONFIG));
  writeFileSync(join(dir, "tasks.json"), JSON.stringify(TASKS));
  mkdirSync(join(dir, "cache"));
  writeFileSync(join(dir, "cache", "cache.db"), "index bytes");
  const serverConfig = join(dir, "server.json");
  writeFileSync(
    serverConfig,
    JSON.stringify({ cacheDir: join(dir, "cache"), vaults: [{ id: "main", path: dir }] }),
  );
  const args = [
    "--config",
    join(dir, "run-config.json"),
    "--tasks",
    join(dir, "tasks.json"),
    "--run-dir",
    join(dir, "run"),
  ];
  return { dir, args, serverConfig };
}

const noNetwork = (): void => {
  expect(vi.mocked(spawn)).not.toHaveBeenCalled();
  expect(vi.mocked(spawnSync)).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
};

describe("agent eval: the live gate", () => {
  it("runs the fake client and starts nothing when --live is absent, key or no key", async () => {
    for (const env of [{}, { ANTHROPIC_API_KEY: PLACEHOLDER }]) {
      const s = scratch();
      const makeLive = vi.fn();
      const log: string[] = [];
      const res = await main(s.args, { env, log: (l) => log.push(l), makeLive });
      expect(res.status).toBe("complete");
      expect(makeLive).not.toHaveBeenCalled();
      noNetwork();
      expect(log.join("\n")).toMatch(/DRY RUN/);
      expect(log.join("\n")).not.toContain(PLACEHOLDER);
      const records = loadRecords(join(s.dir, "run"));
      expect(records).toHaveLength(6);
      expect(records.every((r) => r.client === "fake")).toBe(true);
      expect(readFileSync(join(s.dir, "run", "summary.md"), "utf8")).toMatch(/DRY RUN/);
    }
  });

  it("refuses --live without an API key in the environment, before building a client", async () => {
    for (const env of [{}, { ANTHROPIC_API_KEY: "" }]) {
      const s = scratch();
      const makeLive = vi.fn();
      const args = [...s.args, "--live", "--server-config", s.serverConfig];
      await expect(main(args, { env, log: () => {}, makeLive })).rejects.toThrow(
        /ANTHROPIC_API_KEY/,
      );
      expect(makeLive).not.toHaveBeenCalled();
      noNetwork();
    }
  });

  it("refuses --live without a server config", async () => {
    const s = scratch();
    const makeLive = vi.fn();
    const deps = { env: { ANTHROPIC_API_KEY: PLACEHOLDER }, log: () => {}, makeLive };
    await expect(main([...s.args, "--live"], deps)).rejects.toThrow(/--server-config/);
    expect(makeLive).not.toHaveBeenCalled();
  });

  it("with the flag and a key, prints the trial count and the maximum cost before any request", async () => {
    const s = scratch();
    const log: string[] = [];
    const inner = makeFakeClient({ correct: () => true });
    let logAtFirstRequest = "";
    const live = {
      kind: "live" as const,
      runTrial: (req: Parameters<typeof inner.runTrial>[0]) => {
        logAtFirstRequest ||= log.join("\n");
        return inner.runTrial(req);
      },
    };
    const makeLive = vi.fn(() => live);
    const res = await main([...s.args, "--live", "--server-config", s.serverConfig], {
      env: { ANTHROPIC_API_KEY: PLACEHOLDER },
      log: (l) => log.push(l),
      makeLive,
    });
    expect(res.status).toBe("complete");
    expect(makeLive).toHaveBeenCalledWith({ serverConfigPath: s.serverConfig });
    expect(logAtFirstRequest).toMatch(/LIVE RUN/);
    expect(logAtFirstRequest).toMatch(/6 trials/);
    // 6 trials x (0.25 ceiling + 1.00 overshoot reserve), below the 60 USD default cap.
    expect(logAtFirstRequest).toMatch(/maximum possible cost: 7\.50 USD/);
    expect(log.join("\n")).not.toContain(PLACEHOLDER);
    expect(loadRecords(join(s.dir, "run")).every((r) => r.client === "live")).toBe(true);
  });

  it("charges an attempt that left no record in the summary written right after the abort", async () => {
    const s = scratch();
    const broken = makeFakeClient({
      correct: () => true,
      patch: () => ({ costKnown: false, usageByModel: {}, finalText: "", exit: 1 }),
    });
    const deps = {
      env: { ANTHROPIC_API_KEY: PLACEHOLDER },
      log: () => {},
      makeLive: vi.fn(() => ({ kind: "live" as const, runTrial: broken.runTrial })),
    };
    const res = await main([...s.args, "--live", "--server-config", s.serverConfig], deps);
    expect(res.status).toBe("aborted");
    expect(res.spentUsd).toBeCloseTo(0.25, 10);
    const summary = (): { chargedUsd: number; lostAttemptsUsd: number } =>
      JSON.parse(readFileSync(join(s.dir, "run", "summary.json"), "utf8"));
    expect(summary()).toMatchObject({ chargedUsd: 0.25, lostAttemptsUsd: 0.25 });
    const again = await main([...s.args, "--report-only"], deps);
    expect(again.spentUsd).toBeCloseTo(0.25, 10);
    expect(summary()).toMatchObject({ chargedUsd: 0.25, lostAttemptsUsd: 0.25 });
  });

  it("--report-only refuses a config or task file the run was not started with", async () => {
    const s = scratch();
    const deps = { env: {}, log: () => {}, makeLive: vi.fn() };
    await expect(main([...s.args, "--report-only"], deps)).rejects.toThrow(/no run/);
    await main(s.args, deps);
    const summary = join(s.dir, "run", "summary.md");
    const before = readFileSync(summary, "utf8");
    expect(before).toMatch(/graph vs grep \(primary\)/);
    const edited = {
      ...RUN_CONFIG,
      primaryContrast: { metric: "success", arm: "grep", baseline: "control" },
    };
    writeFileSync(join(s.dir, "run-config.json"), JSON.stringify(edited));
    await expect(main([...s.args, "--report-only"], deps)).rejects.toThrow(
      /different run \(its config differs\)/,
    );
    expect(readFileSync(summary, "utf8")).toBe(before);
    writeFileSync(join(s.dir, "run-config.json"), JSON.stringify(RUN_CONFIG));
    writeFileSync(join(s.dir, "tasks.json"), JSON.stringify([...TASKS].reverse()));
    await expect(main([...s.args, "--report-only"], deps)).rejects.toThrow(
      /different run \(its tasksSha256 differs\)/,
    );
    writeFileSync(join(s.dir, "tasks.json"), JSON.stringify(TASKS));
    const res = await main([...s.args, "--report-only"], deps);
    expect(res).toMatchObject({ status: "complete", ran: 0 });
    expect(readFileSync(summary, "utf8")).toBe(before);
  });

  it("refuses a task file below the configured minimum", async () => {
    const s = scratch();
    writeFileSync(join(s.dir, "run-config.json"), JSON.stringify({ ...RUN_CONFIG, minTasks: 30 }));
    await expect(main(s.args, { env: {}, log: () => {}, makeLive: vi.fn() })).rejects.toThrow(
      /at least 30/,
    );
  });
});

describe("agent eval: the live client, with the process spawn replaced", () => {
  const RESULT = {
    type: "result",
    result: "ANSWER: teal",
    num_turns: 3,
    total_cost_usd: 0.04,
    modelUsage: {
      "claude-sonnet-test": {
        inputTokens: 1200,
        outputTokens: 300,
        cacheReadInputTokens: 5000,
        cacheCreationInputTokens: 800,
        costUSD: 0.04,
      },
    },
  };
  const TAP = [
    { t: 1, dir: "s2c", tool: "<tools/list>", toolNames: ["search_text", "search_regex"] },
    { t: 2, dir: "s2c", tool: "search_text", args: { query: "teal" }, isError: false },
    { t: 3, dir: "blocked", tool: "read_note" },
  ];

  it("turns a client transcript and a tap log into one trial outcome", () => {
    const out = outcomeFromClient(
      { raw: `${JSON.stringify(RESULT)}\n`, exit: 0, timedOut: false },
      TAP,
    );
    expect(out.finalText).toBe("ANSWER: teal");
    expect(out.usageByModel).toEqual({
      "claude-sonnet-test": { input: 1200, output: 300, cacheRead: 5000, cacheWrite: 800 },
    });
    expect(out.reportedCostUsd).toBe(0.04);
    expect(out.costKnown).toBe(true);
    expect(out.advertisedTools).toEqual(["search_text", "search_regex"]);
    expect(out.toolCalls).toEqual([
      { tool: "search_text", isError: false },
      { tool: "read_note", isError: true, blocked: true },
    ]);
  });

  it("counts a forwarded call that never got an answer", () => {
    const tap = [
      { t: 1, dir: "sent", tool: "search_text" },
      { t: 2, dir: "s2c", tool: "search_text", isError: false },
      { t: 3, dir: "sent", tool: "search_text" },
      { t: 4, dir: "sent", tool: "search_regex" },
    ];
    const out = outcomeFromClient({ raw: "", exit: null, timedOut: true }, tap);
    expect(out.toolCalls).toEqual([
      { tool: "search_text", isError: false },
      { tool: "search_text", isError: true, unanswered: true },
      { tool: "search_regex", isError: true, unanswered: true },
    ]);
  });

  it("marks the cost unknown when the client printed no result", () => {
    const out = outcomeFromClient({ raw: "", exit: null, timedOut: true }, []);
    expect(out.costKnown).toBe(false);
    expect(out.timedOut).toBe(true);
    expect(out.usageByModel).toEqual({});
  });

  it("gives the proxy the arm's tool list and forces the flat facade on a private cache", () => {
    const env = tapEnvFor({
      tapLog: "/t/tap.jsonl",
      server: ["node", "cli.js"],
      tools: ARM_TOOLS.grep,
      cacheDir: "/trial",
    });
    expect(JSON.parse(env.TAP_ALLOW ?? "null")).toEqual(["search_text", "search_regex"]);
    // The server lets this variable override the config file, so the trial pins it to its own copy.
    expect(env.RELIQUARY_TC_CACHE_DIR).toBe("/trial");
    const none = tapEnvFor({ tapLog: "x", server: [], tools: [], cacheDir: "/trial" });
    expect(JSON.parse(none.TAP_ALLOW ?? "null")).toEqual([]);
    const cfg = trialServerConfig({ cacheDir: "/shared", toolFacade: { mode: "triad" } }, "/trial");
    expect(cfg).toMatchObject({
      cacheDir: "/trial",
      toolFacade: { mode: "flat" },
      transports: { stdio: true, http: { enabled: false } },
    });
  });

  it("spawns the client with the per-trial budget, no built-in tools, and removes its cache copy", () => {
    const s = scratch();
    const trialDir = join(s.dir, "trial");
    let seen: { cmd: string; args: string[]; cacheCopied: boolean } | undefined;
    vi.mocked(spawnSync).mockImplementationOnce(((cmd: string, args: string[]) => {
      const mcp = JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1] ?? "", "utf8"));
      const env = mcp.mcpServers["reliquary-tc"].env as Record<string, string>;
      writeFileSync(env.TAP_LOG ?? "", `${TAP.map((e) => JSON.stringify(e)).join("\n")}\n`);
      const trialConfig = JSON.parse(readFileSync(join(trialDir, "config.json"), "utf8"));
      seen = {
        cmd,
        args,
        cacheCopied: readFileSync(join(trialConfig.cacheDir, "cache.db"), "utf8") === "index bytes",
      };
      expect(JSON.parse(env.TAP_ALLOW ?? "null")).toEqual(["search_text", "search_regex"]);
      return { status: 0, stdout: `${JSON.stringify(RESULT)}\n`, stderr: "" };
    }) as unknown as typeof spawnSync);
    const client = makeLiveClient({ serverConfigPath: s.serverConfig, env: {} });
    const cfg = parseRunConfig(RUN_CONFIG);
    const out = client.runTrial({
      task: { id: "a", question: "Which colour?", answer: { allOf: ["teal"] } },
      arm: "grep",
      rep: 1,
      tools: ARM_TOOLS.grep,
      model: cfg.model,
      maxTrialUsd: cfg.maxTrialUsd,
      timeoutMs: 1000,
      trialDir,
    });
    expect(seen?.cmd).toBe("/trusted/bin/claude");
    const args = seen?.args ?? [];
    expect(args[args.indexOf("--max-budget-usd") + 1]).toBe("0.25");
    expect(args[args.indexOf("--model") + 1]).toBe("claude-sonnet-test");
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args).toContain("--strict-mcp-config");
    expect(seen?.cacheCopied).toBe(true);
    expect(out.advertisedTools).toEqual(["search_text", "search_regex"]);
    expect(out.reportedCostUsd).toBe(0.04);
    expect(readFileSync(join(s.dir, "cache", "cache.db"), "utf8")).toBe("index bytes");
    expect(() => readFileSync(join(trialDir, "cache", "cache.db"))).toThrow();
  });

  const serverConfigWith = (dir: string, body: Record<string, unknown>): string => {
    const path = join(dir, "server-variant.json");
    writeFileSync(path, JSON.stringify({ vaults: [{ id: "main", path: dir }], ...body }));
    return path;
  };

  it("finds the source cache the way the server does, not relative to the working directory", () => {
    const s = scratch();
    const relative = serverConfigWith(s.dir, { cacheDir: "agent-eval-rel-cache" });
    expect(resolveServerConfig(relative, {}).cacheDir).toBe(
      join(homedir(), "agent-eval-rel-cache"),
    );
    const omitted = serverConfigWith(s.dir, {});
    expect(() => resolveServerConfig(omitted, {})).toThrow(/requires cacheDir to be set/);
    expect(() => makeLiveClient({ serverConfigPath: omitted, env: {} })).toThrow(/cacheDir/);
    // The server's own override: with the variable set, that directory is the source.
    const override = join(s.dir, "cache");
    expect(resolveServerConfig(relative, { RELIQUARY_TC_CACHE_DIR: override }).cacheDir).toBe(
      override,
    );
  });

  it("fingerprints the effective server config, so an edit or an override changes it", () => {
    const s = scratch();
    const a = makeLiveClient({ serverConfigPath: s.serverConfig, env: {} }).fingerprint;
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(makeLiveClient({ serverConfigPath: s.serverConfig, env: {} }).fingerprint).toBe(a);
    const moved = join(s.dir, "other-cache");
    const viaEnv = { RELIQUARY_TC_CACHE_DIR: moved };
    expect(makeLiveClient({ serverConfigPath: s.serverConfig, env: viaEnv }).fingerprint).not.toBe(
      a,
    );
    const edited = serverConfigWith(s.dir, {
      cacheDir: join(s.dir, "cache"),
      vaults: [{ id: "other", path: s.dir }],
    });
    expect(makeLiveClient({ serverConfigPath: edited, env: {} }).fingerprint).not.toBe(a);
  });

  it("keeps the trial on its private cache when the invoking shell sets the cache variable", () => {
    const s = scratch();
    const trialDir = join(s.dir, "trial");
    const shell = { RELIQUARY_TC_CACHE_DIR: join(s.dir, "cache") };
    let effective = "";
    vi.mocked(spawnSync).mockImplementationOnce(((_cmd: string, args: string[]) => {
      const mcp = JSON.parse(readFileSync(args[args.indexOf("--mcp-config") + 1] ?? "", "utf8"));
      const proxyEnv = mcp.mcpServers["reliquary-tc"].env as Record<string, string>;
      // What the trial's server resolves, by the server's own loader, with the shell's variable
      // inherited and the proxy's environment on top.
      const raw = readConfigFile(join(trialDir, "config.json"));
      effective = finalizeConfig(raw, { ...shell, ...proxyEnv }).cacheDir;
      return { status: 0, stdout: `${JSON.stringify(RESULT)}\n`, stderr: "" };
    }) as unknown as typeof spawnSync);
    makeLiveClient({ serverConfigPath: s.serverConfig, env: shell }).runTrial({
      task: { id: "a", question: "Which colour?", answer: { allOf: ["teal"] } },
      arm: "control",
      rep: 1,
      tools: [],
      model: "claude-sonnet-test",
      maxTrialUsd: 0.25,
      timeoutMs: 1000,
      trialDir,
    });
    expect(effective).toBe(join(trialDir, "cache"));
    expect(effective).not.toBe(shell.RELIQUARY_TC_CACHE_DIR);
  });
});

describe("tap proxy: per-arm tool filter", () => {
  it("keeps only the allowed tools in a tools/list result and leaves the rest of it alone", () => {
    const result = {
      tools: [{ name: "search_text" }, { name: "write_note" }, { name: "vault_graph_search" }],
      nextCursor: "page-2",
    };
    expect(filterToolsList(result, new Set(["vault_graph_search"]))).toEqual({
      tools: [{ name: "vault_graph_search" }],
      nextCursor: "page-2",
    });
    expect(filterToolsList(result, new Set())).toEqual({ tools: [], nextCursor: "page-2" });
    expect(filterToolsList({ other: 1 }, new Set(["x"]))).toEqual({ other: 1 });
  });

  it("reads the allow list strictly: absent means no filter, an empty list means no tools", () => {
    expect(parseAllow(undefined)).toBeUndefined();
    expect(parseAllow("[]")?.size).toBe(0);
    expect([...(parseAllow('["search_text"]') ?? [])]).toEqual(["search_text"]);
    expect(() => parseAllow("search_text")).toThrow(/TAP_ALLOW/);
    expect(() => parseAllow('{"search_text":true}')).toThrow(/TAP_ALLOW/);
  });

  it("answers a call to a tool outside the list itself", () => {
    const unknown = {
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32602, message: "Unknown tool: write_note" },
    };
    expect(refusal(7, "write_note")).toEqual(unknown);
    const allow = new Set(["search_text"]);
    const call = (name: string) => ({ id: 7, method: "tools/call", params: { name } });
    expect(gate(call("write_note"), allow)).toEqual({ response: unknown, blocked: "write_note" });
    expect(gate(call("search_text"), allow)).toBeUndefined();
    // A facade meta-tool is not the arm's tool either, whatever capability it names.
    expect(gate(call("call_capability"), allow)?.blocked).toBe("call_capability");
    expect(gate({ id: 1, method: "tools/list" }, allow)).toBeUndefined();
    expect(gate({ method: "notifications/initialized" }, allow)).toBeUndefined();
  });

  it("closes the resource and prompt routes to the vault", () => {
    const none = new Set<string>();
    expect(gate({ id: 2, method: "resources/list" }, none)).toEqual({
      response: { jsonrpc: "2.0", id: 2, result: { resources: [] } },
    });
    expect(gate({ id: 3, method: "prompts/list" }, none)?.response).toMatchObject({
      result: { prompts: [] },
    });
    const read = gate({ id: 4, method: "resources/read", params: { uri: "x" } }, none);
    expect(read?.blocked).toBe("<resources/read>");
    expect(read?.response).toMatchObject({ id: 4, error: { code: -32601 } });
  });
});
