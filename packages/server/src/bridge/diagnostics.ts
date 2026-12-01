import { type ErrorCode, ReliquaryTcError } from "@the-40-thieves/reliquary-tc-shared";

// The companion has privileged credentials. Only locally defined diagnostics cross this boundary.
const MESSAGES = new Map<string, string>([
  ["plugin_missing", "companion reports that the plugin is missing"],
  ["plugin_unreachable", "companion could not reach the plugin"],
  ["invalid_input", "companion rejected the input"],
  ["dql_error", "companion could not evaluate the Dataview query"],
  ["jsonlogic_error", "companion could not evaluate the JSONLogic expression"],
  ["operation_timeout", "companion operation timed out"],
  ["note_not_found", "companion could not find the note"],
  ["note_exists", "companion reports that the note already exists"],
  ["acl_denied", "companion denied the operation"],
] satisfies [ErrorCode, string][]);

export function companionError(code: unknown, status: number, plugin?: string): ReliquaryTcError {
  const details = { ...(plugin ? { plugin } : {}), http_status: status };
  if (typeof code === "string") {
    const message = MESSAGES.get(code);
    if (message !== undefined) return new ReliquaryTcError(code as ErrorCode, message, details);
  }
  return new ReliquaryTcError("plugin_unreachable", "companion returned an error", {
    ...details,
    bridge_code: "unknown",
  });
}
