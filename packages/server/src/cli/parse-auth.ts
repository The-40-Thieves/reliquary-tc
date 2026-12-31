// `reliquary-tc auth rotate-key|list|revoke` and `auth as set-password|reset-credentials|grants` argv parsing. Split out of args.ts for the same reason
// parse-telemetry.ts documents: args.ts sits at biome's file-length floor. No dependency on
// args.ts, so importing it from there creates no cycle.
import {
  isKeyAlg,
  isKeyPurpose,
  type KeyAlg,
  type KeyPurpose,
  MAX_ROTATION_GRACE_SECONDS,
} from "../auth/signing-keys";
import { CliError } from "./cli-error";
import { flagValue, positional } from "./flag-value";

export interface AuthCommand {
  kind: "auth";
  sub:
    | "rotate-key"
    | "list"
    | "revoke"
    | "as-set-password"
    | "as-reset-credentials"
    | "as-grants-list"
    | "as-grants-revoke"
    | "as-clients-list"
    | "as-clients-remove"
    | "as-reviewers-list"
    | "as-reviewers-add"
    | "as-reviewers-revoke"
    | "as-reviewers-check"
    | "as-review-audit"
    | "as-review-status"
    | "as-vaults-show"
    | "as-vaults-set"
    | "as-vaults-clear"
    | "as-scopes-show"
    | "as-scopes-set"
    | "as-scopes-clear";
  configPath?: string;
  json?: boolean;
  /** `revoke`: the token id to revoke. */
  jti?: string;
  /** `revoke`: free-text reason recorded with the revocation. */
  reason?: string;
  /** `rotate-key`: seconds the previous key keeps verifying. Absent -> auth.rotationGraceSeconds
   *  (default 0, immediate). An explicit 0 overrides a non-zero config default. */
  graceSeconds?: number;
  /** `rotate-key`: algorithm of the new key. Default HS256 (`mint`) or ES256 (`as`). */
  alg?: KeyAlg;
  /** `rotate-key`: which key to rotate, `mint` (default: hand-minted tokens) or `as` (the
   *  authorization server's access-token key). The other purpose's key is untouched. */
  purpose?: KeyPurpose;
  /** `list`: include expired tokens (`as grants list`: include revoked grants). */
  all?: boolean;
  /** `as grants revoke`: the grant id to revoke. */
  grantId?: string;
  clientId?: string;
  designationId?: string;
  readGrantId?: string;
  /** `as reviewers check`: a vault-relative note path to test the read rules against. */
  notePath?: string;
  /** `as review audit`: a duration (`7d`, `12h`, `30m`) or a date; older histories are left out. */
  since?: string;
  /** `as review audit`: how many histories to print, newest kept. */
  limit?: number;
  /** `list`: show signing keys instead of tokens. */
  keys?: boolean;
  /** `as set-password`, `as reset-credentials`: the operator account name (default `operator`; for a
   *  reset, the only operator). */
  user?: string;
  /** `as vaults set`: the vault ids the account is limited to. */
  vaults?: string[];
  /** `as scopes set`: the scopes the account's grants are limited to. */
  scopes?: string[];
  /** `as vaults set|clear`, `as scopes set|clear`: apply even though it changes what a live grant issues. */
  yes?: boolean;
  /** `as set-password`, `as reset-credentials`: read the password from standard input instead of prompting. */
  stdin?: boolean;
  /** `as reset-credentials`: also revoke every grant and refresh-token family of the operator. */
  revokeGrants?: boolean;
}

const SUBS = ["rotate-key", "list", "revoke"] as const;
const VALUE_FLAGS = ["--config", "--reason", "--grace", "--alg", "--purpose", "--user"];

/** Operator-owned grant and registration management. */
function parseAuthAsEntries(
  args: string[],
  clients: boolean,
): AuthCommand | { kind: "error"; message: string } {
  const group = clients ? "clients" : "grants";
  const action = clients ? "remove" : "revoke";
  const sub = args[0];
  if (sub !== "list" && sub !== action) {
    return { kind: "error", message: `unknown auth as ${group} subcommand: ${sub ?? "(none)"}` };
  }
  const rest = args.slice(1);
  const scan = rest.filter((a, i) => {
    if (a.startsWith("-")) return false;
    const prev = rest[i - 1];
    return !(prev !== undefined && VALUE_FLAGS.includes(prev));
  });
  const id = sub === action ? scan[0] : undefined;
  if (sub === action && id === undefined) {
    return {
      kind: "error",
      message: `auth as ${group} ${action} requires a <${clients ? "client" : "grant"} id>`,
    };
  }
  const configPath =
    flagValue(rest, "--config") ?? positional(sub === action ? scan.slice(1) : scan);
  const reason = flagValue(rest, "--reason");
  return {
    kind: "auth",
    sub: clients
      ? sub === "list"
        ? "as-clients-list"
        : "as-clients-remove"
      : sub === "list"
        ? "as-grants-list"
        : "as-grants-revoke",
    ...(configPath !== undefined ? { configPath } : {}),
    json: rest.includes("--json"),
    all: rest.includes("--all"),
    ...(id !== undefined ? (clients ? { clientId: id } : { grantId: id }) : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

type Parsed = AuthCommand | { kind: "error"; message: string };

/**
 * A strict scan for the commands that take no positional config path: every flag must be listed and
 * may appear once, a value flag must carry a non-empty value. Undefined on any violation.
 */
function scanStrict(
  args: string[],
  valueFlags: readonly string[],
  switches: readonly string[],
): { ids: string[]; values: Map<string, string>; seen: Set<string> } | undefined {
  const seen = new Set<string>();
  const values = new Map<string, string>();
  const ids: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith("-")) {
      ids.push(arg);
      continue;
    }
    const name = arg.split("=", 1)[0] as string;
    if (seen.has(name)) return undefined;
    seen.add(name);
    if (valueFlags.includes(name)) {
      const value = flagValue(arg === name ? [arg, args[i + 1] ?? ""] : [arg], name);
      if (!value) return undefined;
      values.set(name, value);
      if (arg === name) i++;
    } else if (arg !== name || !switches.includes(name)) {
      return undefined;
    }
  }
  return { ids, values, seen };
}

function parseReviewers(rest: string[]): Parsed {
  const action = rest[0];
  const bad = {
    kind: "error" as const,
    message:
      "auth as reviewers requires list, add <grant-id> --user <operator> --read-grant <id>, revoke <designation-id>, or check <designation-id> [--path <note>]",
  };
  const extraFlags =
    action === "add" ? ["--user", "--read-grant"] : action === "check" ? ["--path"] : [];
  const scan = scanStrict(
    rest.slice(1),
    ["--config", ...extraFlags],
    action === "list" ? ["--json", "--all"] : ["--json"],
  );
  if (scan === undefined) return bad;
  const { ids, values, seen } = scan;
  const user = values.get("--user");
  const readGrantId = values.get("--read-grant");
  const configPath = values.get("--config");
  const base = {
    kind: "auth" as const,
    ...(configPath ? { configPath } : {}),
    json: seen.has("--json"),
  };
  if (action === "list" && ids.length === 0)
    return { ...base, sub: "as-reviewers-list", all: seen.has("--all") };
  if (action === "add" && ids.length === 1 && user && readGrantId)
    return { ...base, sub: "as-reviewers-add", grantId: ids[0], user, readGrantId };
  if (action === "revoke" && ids.length === 1)
    return { ...base, sub: "as-reviewers-revoke", designationId: ids[0] };
  const notePath = values.get("--path");
  if (action === "check" && ids.length === 1)
    return {
      ...base,
      sub: "as-reviewers-check",
      designationId: ids[0],
      ...(notePath ? { notePath } : {}),
    };
  return bad;
}

/** `auth as review audit|status`: read-only reports. Nothing here decides a review. */
function parseReview(rest: string[]): Parsed {
  const action = rest[0];
  const bad = {
    kind: "error" as const,
    message: "auth as review requires audit [--since DURATION_OR_DATE] [--limit N], or status",
  };
  if (action !== "audit" && action !== "status") return bad;
  const scan = scanStrict(
    rest.slice(1),
    action === "audit" ? ["--config", "--since", "--limit"] : ["--config"],
    ["--json"],
  );
  if (scan === undefined || scan.ids.length > 0) return bad;
  const configPath = scan.values.get("--config");
  const base = {
    kind: "auth" as const,
    ...(configPath ? { configPath } : {}),
    json: scan.seen.has("--json"),
  };
  if (action === "status") return { ...base, sub: "as-review-status" };
  const since = scan.values.get("--since");
  const rawLimit = scan.values.get("--limit");
  const limit = rawLimit === undefined ? undefined : Number(rawLimit);
  if (limit !== undefined && !(Number.isSafeInteger(limit) && limit >= 1 && limit <= 10_000))
    return bad;
  return {
    ...base,
    sub: "as-review-audit",
    ...(since ? { since } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

/** `auth as vaults|scopes show|set|clear`: an account's allowed vaults or allowed scopes. */
function parseAccountBound(group: "vaults" | "scopes", rest: string[]): Parsed {
  const action = rest[0];
  const listFlag = `--${group}`;
  const item = group === "vaults" ? "<id>" : "<scope>";
  const bad = {
    kind: "error" as const,
    message: `auth as ${group} requires show --user <name>, set --user <name> ${listFlag} ${item}[,${item}...] [--yes], or clear --user <name> [--yes]`,
  };
  if (action !== "show" && action !== "set" && action !== "clear") return bad;
  const scan = scanStrict(
    rest.slice(1),
    action === "set" ? ["--config", "--user", listFlag] : ["--config", "--user"],
    action === "show" ? ["--json"] : ["--json", "--yes"],
  );
  const user = scan?.values.get("--user");
  if (scan === undefined || scan.ids.length > 0 || !user) return bad;
  const configPath = scan.values.get("--config");
  const base = {
    kind: "auth" as const,
    ...(configPath ? { configPath } : {}),
    json: scan.seen.has("--json"),
    user,
  };
  if (action === "show") return { ...base, sub: `as-${group}-show` };
  const yes = scan.seen.has("--yes");
  if (action === "clear") return { ...base, sub: `as-${group}-clear`, yes };
  const list = (scan.values.get(listFlag) ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (list.length === 0) return bad;
  return group === "vaults"
    ? { ...base, sub: "as-vaults-set", vaults: list, yes }
    : { ...base, sub: "as-scopes-set", scopes: list, yes };
}

/** `auth as <sub>`: `set-password`, `reset-credentials` and `grants`. */
function parseAuthAs(rest: string[]): AuthCommand | { kind: "error"; message: string } {
  if (rest[0] === "reviewers") return parseReviewers(rest.slice(1));
  if (rest[0] === "review") return parseReview(rest.slice(1));
  if (rest[0] === "vaults" || rest[0] === "scopes")
    return parseAccountBound(rest[0], rest.slice(1));
  if (rest[0] === "grants" || rest[0] === "clients")
    return parseAuthAsEntries(rest.slice(1), rest[0] === "clients");
  const reset = rest[0] === "reset-credentials";
  if (rest[0] !== "set-password" && !reset) {
    return { kind: "error", message: `unknown auth as subcommand: ${rest[0] ?? "(none)"}` };
  }
  const args = rest.slice(1);
  if (!reset && args.includes("--revoke-grants")) {
    return {
      kind: "error",
      message: "--revoke-grants applies only to `auth as reset-credentials`",
    };
  }
  const user = flagValue(args, "--user");
  const scan = args.filter((a, i) => {
    if (a.startsWith("-")) return false;
    const prev = args[i - 1];
    return !(prev !== undefined && VALUE_FLAGS.includes(prev));
  });
  const configPath = flagValue(args, "--config") ?? positional(scan);
  return {
    kind: "auth",
    sub: reset ? "as-reset-credentials" : "as-set-password",
    ...(configPath !== undefined ? { configPath } : {}),
    json: args.includes("--json"),
    stdin: args.includes("--stdin"),
    ...(user !== undefined ? { user } : {}),
    ...(reset ? { revokeGrants: args.includes("--revoke-grants") } : {}),
  };
}

export function parseAuth(rest: string[]): AuthCommand | { kind: "error"; message: string } {
  if (rest[0] === "as") return parseAuthAs(rest.slice(1));
  const sub = SUBS.find((s) => s === rest[0]);
  if (sub === undefined) {
    return { kind: "error", message: `unknown auth subcommand: ${rest[0] ?? "(none)"}` };
  }
  const args = rest.slice(1);
  // Value-taking flags are stripped before the positional scan so a flag's VALUE (a reason
  // sentence, a number) is never mistaken for the jti or the config path.
  const scan = args.filter((a, i) => {
    if (a.startsWith("-")) return false;
    const prev = args[i - 1];
    return !(prev !== undefined && VALUE_FLAGS.includes(prev));
  });
  if (args.includes("--stdin") || flagValue(args, "--user") !== undefined) {
    throw new CliError(
      "--stdin and --user apply only to `auth as set-password` and `auth as reset-credentials`",
    );
  }
  const configFlag = flagValue(args, "--config");
  let jti: string | undefined;
  let configPositional = scan;
  if (sub === "revoke") {
    jti = scan[0];
    if (jti === undefined) throw new CliError("auth revoke requires a <jti>");
    configPositional = scan.slice(1);
  }
  const configPath = configFlag ?? positional(configPositional);
  const graceRaw = flagValue(args, "--grace");
  const graceSeconds = graceRaw === undefined ? undefined : Number(graceRaw);
  if (graceSeconds !== undefined && !(Number.isFinite(graceSeconds) && graceSeconds >= 0)) {
    throw new CliError(`--grace must be a non-negative number of seconds, got: ${graceRaw}`);
  }
  if (graceSeconds !== undefined && graceSeconds > MAX_ROTATION_GRACE_SECONDS) {
    throw new CliError(
      `--grace is capped at ${MAX_ROTATION_GRACE_SECONDS} seconds (7 days), got: ${graceRaw}`,
    );
  }
  const algRaw = flagValue(args, "--alg");
  if (algRaw !== undefined && !isKeyAlg(algRaw)) {
    throw new CliError(`--alg must be one of HS256, ES256, EdDSA, got: ${algRaw}`);
  }
  if (algRaw !== undefined && sub !== "rotate-key") {
    throw new CliError("--alg applies only to `auth rotate-key`");
  }
  const purposeRaw = flagValue(args, "--purpose");
  if (purposeRaw !== undefined && !isKeyPurpose(purposeRaw)) {
    throw new CliError(`--purpose must be one of mint, as, got: ${purposeRaw}`);
  }
  if (purposeRaw !== undefined && sub !== "rotate-key") {
    throw new CliError("--purpose applies only to `auth rotate-key`");
  }
  const reason = flagValue(args, "--reason");
  return {
    kind: "auth",
    sub,
    ...(configPath !== undefined ? { configPath } : {}),
    json: args.includes("--json"),
    ...(jti !== undefined ? { jti } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(graceSeconds !== undefined ? { graceSeconds } : {}),
    ...(algRaw !== undefined ? { alg: algRaw } : {}),
    ...(purposeRaw !== undefined ? { purpose: purposeRaw as KeyPurpose } : {}),
    all: args.includes("--all"),
    keys: args.includes("--keys"),
  };
}
