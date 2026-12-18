// `reliquary-tc ledger verify` argv parsing. Split out of args.ts for the same reason
// parse-auth.ts documents: args.ts sits at biome's file-length floor.
import { flagValue, positional } from "./flag-value";

export interface LedgerCommand {
  kind: "ledger";
  sub: "verify";
  configPath?: string;
  json?: boolean;
  vault: string;
}

const VALUE_FLAGS = ["--config", "--vault"];

export function parseLedgerCommand(
  rest: string[],
): LedgerCommand | { kind: "error"; message: string } {
  if (rest[0] !== "verify") {
    return { kind: "error", message: `unknown ledger subcommand: ${rest[0] ?? "(none)"}` };
  }
  const args = rest.slice(1);
  // A value-taking flag's VALUE is never mistaken for the config path.
  const scan = args.filter((a, i) => {
    if (a.startsWith("-")) return false;
    const prev = args[i - 1];
    return !(prev !== undefined && VALUE_FLAGS.includes(prev));
  });
  const vault = flagValue(args, "--vault");
  if (vault === undefined) return { kind: "error", message: "ledger verify needs --vault <id>" };
  const configPath = flagValue(args, "--config") ?? positional(scan);
  return {
    kind: "ledger",
    sub: "verify",
    vault,
    ...(configPath !== undefined ? { configPath } : {}),
    json: args.includes("--json"),
  };
}
