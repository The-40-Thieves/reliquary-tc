// `reliquary-tc board holds|approve|deny` argv parsing. Split out of args.ts for the same reason
// parse-auth.ts documents: args.ts sits at biome's file-length floor.
import { flagValue, positional } from "./flag-value";

export type BoardCommand =
  | { kind: "board"; sub: "holds"; all: boolean; json?: boolean; configPath?: string }
  | { kind: "board"; sub: "approve" | "deny"; ref: string; configPath?: string };

const VALUE_FLAGS = ["--config"];

export function parseBoard(rest: string[]): BoardCommand | { kind: "error"; message: string } {
  // Indexing past the end gives undefined; the annotations say so (no noUncheckedIndexedAccess).
  const sub: string | undefined = rest[0];
  const args = rest.slice(1);
  // A value-taking flag's VALUE is never mistaken for a positional.
  const positionals = args.filter((a, i) => {
    if (a.startsWith("-")) return false;
    const prev: string | undefined = args[i - 1];
    return !(prev !== undefined && VALUE_FLAGS.includes(prev));
  });
  const configPath = flagValue(args, "--config");
  const config = configPath !== undefined ? { configPath } : {};
  if (sub === "holds") {
    const path = configPath ?? positional(positionals);
    return {
      kind: "board",
      sub,
      all: args.includes("--all"),
      ...(args.includes("--json") ? { json: true } : {}),
      ...(path !== undefined ? { configPath: path } : {}),
    };
  }
  if (sub === "approve" || sub === "deny") {
    const ref: string | undefined = positionals[0];
    if (ref === undefined) return { kind: "error", message: `board ${sub} needs a reference` };
    if (positionals.length > 1) {
      return { kind: "error", message: `board ${sub} takes one reference` };
    }
    return { kind: "board", sub, ref, ...config };
  }
  return { kind: "error", message: `unknown board subcommand: ${sub ?? "(none)"}` };
}
