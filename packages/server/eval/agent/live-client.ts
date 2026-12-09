// The live client: one paid Claude Code run per trial, through the write-ergonomics drivers. It is
// only built when run.ts was given --live and found an API key. The server sits behind the tap
// proxy, which filters the advertised tool list down to the arm's tools (TAP_ALLOW) and records
// every call; the client gets no built-in tool, so the proxy's list is all it has.
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { finalizeConfig, readConfigFile } from "../../src/config/load";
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

const TAP_FILE = "tap.jsonl";

type Env = Readonly<Record<string, string | undefined>>;

export interface LiveOptions {
  /** A server config whose vault is indexed. Its cacheDir is copied per trial, never written. */
  serverConfigPath: string;
  /** The environment the server's config overlays are read from (default: this process's). */
  env?: Env;
}

/** The server config as the server itself would load it from `path` under `env`. */
export interface ResolvedServerConfig {
  /** The file's own content, before any environment overlay. */
  raw: Record<string, unknown>;
  /** Where the index lives: the server's rules for a relative, defaulted or overridden cacheDir. */
  cacheDir: string;
  /** sha256 of the effective config. The run identity keeps it, so a resume must match. */
  sha256: string;
}

/** Load a server config through the server's own loader, so the source cache directory and the
 *  fingerprint are what the server would use and not a second reading of the file. An invalid
 *  config, or one with no usable cacheDir, throws here, before any trial. */
export function resolveServerConfig(path: string, env: Env): ResolvedServerConfig {
  const raw = readConfigFile(path);
  const effective = finalizeConfig(structuredClone(raw), { ...env });
  const sha256 = createHash("sha256").update(JSON.stringify(effective)).digest("hex");
  return { raw, cacheDir: effective.cacheDir, sha256 };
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

/** The proxy's environment, which the server it spawns inherits. RELIQUARY_TC_CACHE_DIR overrides
 *  the config file's cacheDir in the server, so it is pinned to the trial's private copy: a value
 *  inherited from the invoking shell would put every trial on one shared cache. */
export function tapEnvFor(o: {
  tapLog: string;
  server: string[];
  tools: readonly string[];
  cacheDir: string;
}): Record<string, string> {
  return {
    TAP_LOG: o.tapLog,
    TAP_VAULT: "",
    TAP_SERVER: JSON.stringify(o.server),
    TAP_ALLOW: JSON.stringify([...o.tools]),
    RELIQUARY_TC_CACHE_DIR: o.cacheDir,
  };
}

const num = (v: unknown): number => (typeof v === "number" ? v : 0);

function usageFrom(result: Json): Record<string, TokenUsage> {
  const perModel = Object.entries((result.modelUsage ?? {}) as Record<string, Json>);
  return Object.fromEntries(
    perModel.map(([model, raw]): [string, TokenUsage] => [
      model,
      {
        input: num(raw.inputTokens),
        output: num(raw.outputTokens),
        cacheRead: num(raw.cacheReadInputTokens),
        cacheWrite: num(raw.cacheCreationInputTokens),
      },
    ]),
  );
}

/** Every call the client made: answered, refused by the proxy, and forwarded but never answered
 *  (a call that hangs until the trial times out still counts as a call). */
function callsFrom(tap: TapLine[]): ToolCall[] {
  const open = new Map<string, number>();
  const calls = tap.flatMap((e): ToolCall[] => {
    if (!e.tool || e.tool === "<tools/list>") return [];
    if (e.dir === "blocked") return [{ tool: e.tool, isError: true, blocked: true }];
    if (e.dir !== "sent" && e.dir !== "s2c") return [];
    open.set(e.tool, (open.get(e.tool) ?? 0) + (e.dir === "sent" ? 1 : -1));
    return e.dir === "s2c" ? [{ tool: e.tool, isError: e.isError === true }] : [];
  });
  const unanswered = [...open].flatMap(([tool, n]) =>
    Array.from(
      { length: Math.max(0, n) },
      (): ToolCall => ({ tool, isError: true, unanswered: true }),
    ),
  );
  return [...calls, ...unanswered];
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

/** Lay out a trial directory: an empty work dir, a private copy of the source cache, and a server
 *  config that points at the copy. */
function prepareTrial(source: ResolvedServerConfig, req: TrialRequest): ClientCtx {
  const dir = req.trialDir;
  rmSync(dir, { recursive: true, force: true });
  const paths = { work: join(dir, "work"), bin: join(dir, "bin"), cache: join(dir, "cache") };
  for (const p of [paths.work, paths.bin]) mkdirSync(p, { recursive: true });
  cpSync(source.cacheDir, paths.cache, { recursive: true });
  const config = join(dir, "config.json");
  const body = trialServerConfig(source.raw, paths.cache);
  writeFileSync(config, `${JSON.stringify(body, null, 2)}\n`);
  const server = ["node", CLI, "serve", config];
  const tapLog = join(dir, TAP_FILE);
  return {
    runDir: dir,
    workDir: paths.work,
    mcpConfig: join(dir, "mcp.json"),
    serverCmd: server,
    tapEnv: tapEnvFor({ tapLog, server, tools: req.tools, cacheDir: paths.cache }),
    prompt: buildPrompt(req.task),
    elicit: false,
    binDir: paths.bin,
    config,
    timeoutMs: req.timeoutMs,
    model: req.model,
    extraArgs: ["--max-budget-usd", String(req.maxTrialUsd)],
  };
}

function runLiveTrial(source: ResolvedServerConfig, req: TrialRequest): TrialOutcome {
  const ctx = prepareTrial(source, req);
  try {
    const out = runClaude(ctx);
    writeFileSync(join(req.trialDir, "client.out"), out.raw);
    return outcomeFromClient(out, readTap(join(req.trialDir, TAP_FILE)));
  } finally {
    rmSync(join(req.trialDir, "cache"), { recursive: true, force: true });
  }
}

/** Resolves the server config once, up front: a config the server would reject fails here. */
export function makeLiveClient(opts: LiveOptions): AgentClient {
  const source = resolveServerConfig(opts.serverConfigPath, opts.env ?? process.env);
  return { kind: "live", fingerprint: source.sha256, runTrial: (req) => runLiveTrial(source, req) };
}
