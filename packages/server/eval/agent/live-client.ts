// The live client: one paid Claude Code run per trial, through the write-ergonomics drivers. It is
// only built when run.ts was given --live and found an API key. The server sits behind the tap
// proxy, which filters the advertised tool list down to the arm's tools (TAP_ALLOW) and records
// every call; the client gets no built-in tool, so the proxy's list is all it has.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  type ClientCtx,
  type ClientOut,
  parseClaudeStream,
  runClaude,
} from "../write-ergonomics/clients";
import { readTap, type TapEntry } from "../write-ergonomics/friction";
import type { AgentClient, ToolCall, TrialOutcome, TrialRequest } from "./client";
import type { TokenUsage } from "./pricing";
import { buildPrompt } from "./tasks";

const CLI = resolve(import.meta.dirname, "../../dist/cli.js");

export interface LiveOptions {
  /** A server config whose vault is indexed. Its cacheDir is copied per trial, never written. */
  serverConfigPath: string;
}

type Json = Record<string, unknown>;
type TapLine = TapEntry & { toolNames?: string[] };

/** The trial's own server config: a private cache copy, flat tool names, stdio only. */
export function trialServerConfig(source: Json, cacheDir: string): Json {
  return {
    ...source,
    cacheDir,
    toolFacade: { mode: "flat" },
    transports: { stdio: true, http: { enabled: false } },
  };
}

export function tapEnvFor(o: {
  tapLog: string;
  server: string[];
  tools: readonly string[];
}): Record<string, string> {
  return {
    TAP_LOG: o.tapLog,
    TAP_VAULT: "",
    TAP_SERVER: JSON.stringify(o.server),
    TAP_ALLOW: JSON.stringify([...o.tools]),
  };
}

const num = (v: unknown): number => (typeof v === "number" ? v : 0);

function usageFrom(result: Json): Record<string, TokenUsage> {
  const out: Record<string, TokenUsage> = {};
  for (const [model, raw] of Object.entries((result.modelUsage ?? {}) as Record<string, Json>)) {
    out[model] = {
      input: num(raw.inputTokens),
      output: num(raw.outputTokens),
      cacheRead: num(raw.cacheReadInputTokens),
      cacheWrite: num(raw.cacheCreationInputTokens),
    };
  }
  return out;
}

function callsFrom(tap: TapLine[]): ToolCall[] {
  return tap.flatMap((e): ToolCall[] => {
    if (!e.tool || e.tool === "<tools/list>") return [];
    if (e.dir === "blocked") return [{ tool: e.tool, isError: true, blocked: true }];
    return e.dir === "s2c" ? [{ tool: e.tool, isError: e.isError === true }] : [];
  });
}

/** One trial outcome from the client's stream-json transcript and the proxy's log. */
export function outcomeFromClient(
  client: Pick<ClientOut, "raw" | "exit" | "timedOut">,
  tap: TapLine[],
): TrialOutcome {
  let result: Json | undefined;
  try {
    const counters = { toolSearchCalls: 0, clientNotFound: 0, clientNotFoundExcerpts: [] };
    result = parseClaudeStream(client.raw, counters);
  } catch {
    /* no result event: timeout or unparseable output */
  }
  const usageByModel = result ? usageFrom(result) : {};
  const lists = tap.filter((e) => e.tool === "<tools/list>" && Array.isArray(e.toolNames));
  return {
    finalText: typeof result?.result === "string" ? result.result : "",
    usageByModel,
    reportedCostUsd: typeof result?.total_cost_usd === "number" ? result.total_cost_usd : undefined,
    costKnown: result !== undefined && Object.keys(usageByModel).length > 0,
    advertisedTools: [...new Set(lists.flatMap((e) => e.toolNames ?? []))],
    toolCalls: callsFrom(tap),
    turns: num(result?.num_turns),
    timedOut: client.timedOut,
    exit: client.exit,
  };
}

function runLiveTrial(opts: LiveOptions, req: TrialRequest): TrialOutcome {
  const dir = req.trialDir;
  rmSync(dir, { recursive: true, force: true });
  const paths = { work: join(dir, "work"), bin: join(dir, "bin"), cache: join(dir, "cache") };
  for (const p of [paths.work, paths.bin]) mkdirSync(p, { recursive: true });
  const source = JSON.parse(readFileSync(opts.serverConfigPath, "utf8")) as Json;
  cpSync(String(source.cacheDir), paths.cache, { recursive: true });
  const config = join(dir, "config.json");
  writeFileSync(config, `${JSON.stringify(trialServerConfig(source, paths.cache), null, 2)}\n`);
  const server = ["node", CLI, "serve", config];
  const tapLog = join(dir, "tap.jsonl");
  const ctx: ClientCtx = {
    runDir: dir,
    workDir: paths.work,
    mcpConfig: join(dir, "mcp.json"),
    serverCmd: server,
    tapEnv: tapEnvFor({ tapLog, server, tools: req.tools }),
    prompt: buildPrompt(req.task),
    elicit: false,
    binDir: paths.bin,
    config,
    timeoutMs: req.timeoutMs,
    model: req.model,
    extraArgs: ["--max-budget-usd", String(req.maxTrialUsd)],
  };
  try {
    const out = runClaude(ctx);
    writeFileSync(join(dir, "client.out"), out.raw);
    return outcomeFromClient(out, readTap(tapLog));
  } finally {
    rmSync(paths.cache, { recursive: true, force: true });
  }
}

export function makeLiveClient(opts: LiveOptions): AgentClient {
  return { kind: "live", runTrial: (req) => runLiveTrial(opts, req) };
}
