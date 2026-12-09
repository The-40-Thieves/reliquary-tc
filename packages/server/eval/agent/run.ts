// Agent eval: does a better retriever make an agent answer more tasks, in fewer tool calls?
//
// Usage:
//   bun eval/agent/run.ts --config <run-config.json> --tasks <tasks.json> --run-dir <dir>
//        [--max-trials N] [--report-only] [--live --server-config <config.json>]
//
// Without --live this is a dry run against the fake client: nothing leaves the process. A paid run
// needs BOTH --live and ANTHROPIC_API_KEY in the environment; see README.md in this folder.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentClient } from "./client";
import { parseRunConfig, type RunConfig } from "./config";
import { makeFakeClient } from "./fake-client";
import type { LiveOptions } from "./live-client";
import { renderTable, summarize } from "./report";
import { type RunResult, runTrials } from "./runner";
import { checkReportIdentity, loadRecords, unrecordedUsd } from "./store";
import { type AgentTask, loadTasks, tasksDigest } from "./tasks";

export interface CliDeps {
  env: Readonly<Record<string, string | undefined>>;
  log: (line: string) => void;
  /** Builds the paid client. Only called after the live gate has passed. */
  makeLive: (opts: LiveOptions) => AgentClient | Promise<AgentClient>;
}

/** The environment variable a paid run requires. Only its presence is ever tested. */
export const LIVE_ENV_NAME = "ANTHROPIC_API_KEY";

const flag = (argv: string[], name: string): string | undefined => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

function required(argv: string[], name: string): string {
  const v = flag(argv, name);
  if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a path`);
  return resolve(v);
}

/** The live gate. The fake client unless --live was given; with --live, refuse (never fall back to
 *  the fake) when the key or the server config is missing. The key is only tested for presence. */
async function selectClient(argv: string[], deps: CliDeps): Promise<AgentClient> {
  if (!argv.includes("--live")) return makeFakeClient();
  const present = Object.entries(deps.env).some(([name, v]) => name === LIVE_ENV_NAME && !!v);
  if (!present)
    throw new Error(`--live needs ${LIVE_ENV_NAME} in the environment; refusing to start`);
  const serverConfig = flag(argv, "--server-config");
  if (serverConfig === undefined || serverConfig.startsWith("--"))
    throw new Error("--live needs --server-config <config.json> (an indexed copy of the corpus)");
  return deps.makeLive({ serverConfigPath: resolve(serverConfig) });
}

function writeSummary(
  runDir: string,
  config: RunConfig,
  tasks: readonly AgentTask[],
  log: CliDeps["log"],
): number {
  const lost = unrecordedUsd(runDir, config.maxTrialUsd);
  const summary = summarize(loadRecords(runDir), config, tasks, lost);
  writeFileSync(join(runDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  const table = renderTable(summary);
  writeFileSync(join(runDir, "summary.md"), table);
  log(table);
  return summary.chargedUsd;
}

export async function main(argv: string[], deps: CliDeps): Promise<RunResult> {
  const runDir = required(argv, "--run-dir");
  const config = parseRunConfig(JSON.parse(readFileSync(required(argv, "--config"), "utf8")));
  const tasks = loadTasks(required(argv, "--tasks"), config.minTasks);
  if (argv.includes("--report-only")) {
    checkReportIdentity(runDir, { config, tasksSha256: tasksDigest(tasks) });
    const spent = writeSummary(runDir, config, tasks, deps.log);
    return { status: "complete", ran: 0, skipped: 0, spentUsd: spent };
  }
  const max = flag(argv, "--max-trials");
  const maxNewTrials = max === undefined ? undefined : Number(max);
  if (maxNewTrials !== undefined && !(Number.isInteger(maxNewTrials) && maxNewTrials > 0))
    throw new Error("--max-trials must be a positive integer");
  const client = await selectClient(argv, deps);
  const result = runTrials({ runDir, config, tasks, client, maxNewTrials, log: deps.log });
  writeSummary(runDir, config, tasks, deps.log);
  deps.log(
    `${result.status}: ran ${result.ran}, skipped ${result.skipped}, spent ${result.spentUsd.toFixed(2)} USD`,
  );
  return result;
}

if ((import.meta as unknown as { main?: boolean }).main) {
  main(process.argv.slice(2), {
    env: process.env,
    log: (line) => process.stdout.write(`${line}\n`),
    makeLive: async (opts) => (await import("./live-client")).makeLiveClient(opts),
  }).then(
    (r) => process.exit(r.status === "complete" || r.status === "max-trials" ? 0 : 3),
    (e) => {
      process.stderr.write(`${e instanceof Error ? e.message : String(e)}\n`);
      process.exit(1);
    },
  );
}
