// The one place the `reliquary-tc elicit` mint command is rendered. Both channels a model can read
// an `elicit_required` refusal from (the text block, error-rendering.ts, and the structured
// `recovery`, elicit-form.ts) build it here, so they cannot drift apart.
import { type LocalLaunch, localLaunchForCaller } from "./elicit-launch";

/** A bare token safe to interpolate into a shell command with no quoting at all. Deliberately
 *  narrow (alnum + a few path/id-shaped punctuation marks) — anything else, including a space,
 *  gets single-quoted below rather than risk missing a metacharacter. */
const SAFE_BARE_ARG = /^[A-Za-z0-9_.:@/-]+$/;

export const REMOTE_APPROVAL_GUIDANCE =
  "Chat approval alone does not satisfy this gate. If this client has no server shell access, " +
  "ask the user to use a client with supported approval prompts or contact the server operator. " +
  "Do not retry until approval is obtained.";

export function approvalDeliveryMessage(delivery: unknown): string | undefined {
  switch (delivery) {
    case "not_offered":
      return "No confirmation prompt was offered for this request.";
    case "cancelled":
      return "The client cancelled the confirmation prompt.";
    case "incomplete":
      return "The confirmation round trip did not complete.";
    default:
      return undefined;
  }
}

export type ApprovalUnavailable = "delivery_unsupported" | "form_not_declared";

export function approvalUnavailableMessage(reason: unknown): string | undefined {
  switch (reason) {
    case "delivery_unsupported":
      return "The current connection cannot deliver a native confirmation prompt.";
    case "form_not_declared":
      return "Form elicitation support was not established for this request.";
    default:
      return undefined;
  }
}

/** THE-1082 fix round 2 (Codex cross-vendor review): shell-quote a value before it goes into the
 *  rendered command line. Neither `tool` nor `vault` is guaranteed shell-safe text: `ctx.vaultId`
 *  (`CallerContext`, `mcp/registry/types.ts`) is a plain `string`, sourced from the vault's
 *  CONFIGURED `id` (`VaultConfigSchema.id`, `packages/shared/src/config/vault.schema.ts` —
 *  `z.string().min(1)`, no character restriction) — NOT the stricter `VaultId` regex primitive
 *  (`^[a-z0-9_-]+$`, `schemas/primitives.ts`) that constrains a TOOL's own `vault` ARGUMENT. A
 *  configured id can legally contain a space, a quote, or a `$(...)` substring. `tool` is an
 *  internal registered-tool name today, never caller-controlled, but is quoted for the same
 *  reason and because nothing here can prove that stays true at every call site forever. Bare only
 *  when the whole value is already shell-safe (`SAFE_BARE_ARG`); otherwise single-quoted, with any
 *  embedded `'` closed-escaped-reopened (`'\''`) — the one escape a single-quoted POSIX/zsh/bash
 *  string needs, since nothing else is special inside one. */
export function shellQuote(value: string): string {
  return SAFE_BARE_ARG.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/** THE-1082 fix round 3 (second cross-vendor review round): render one `--flag value` pair,
 *  choosing the `--flag=value` form whenever `value` starts with `-`. A configured vault id MAY
 *  start with `-` (`VaultConfigSchema.id` allows it, and `SAFE_BARE_ARG` above happily treats `-`
 *  as bare-safe), so e.g. a vault named `-prod` rendered as `--vault -prod` passes a real shell
 *  through untouched — shell quoting cannot help here, since the shell already stripped it before
 *  `reliquary-tc` ever sees argv — but `cli/args.ts`'s `flagValue` then reads the NEXT token
 *  (`-prod`) as itself another flag and refuses with "requires a value". The `=` form sidesteps
 *  that: `flagValue` now recognises `--flag=value` as one token, so `-prod` never has to look like
 *  a free-standing argv element. Used unconditionally for every rendered flag (not just `--vault`)
 *  since nothing here can promise `tool`/`args_hash` will never start with `-` either. */
function renderFlag(flag: string, value: string, quote = shellQuote): string {
  const quoted = quote(value);
  return value.startsWith("-") ? `${flag}=${quoted}` : `${flag} ${quoted}`;
}

const WINDOWS_EXPANDED = /[$`%"]/;

/** A launch path on Windows. Double quotes are the one form cmd, PowerShell and Git Bash all
 *  read; a path one of them would expand inside double quotes keeps the single-quoted form. */
function windowsQuote(value: string): string {
  if (SAFE_BARE_ARG.test(value)) return value;
  return WINDOWS_EXPANDED.test(value) ? shellQuote(value) : `"${value}"`;
}

function launchQuote(launch: LocalLaunch): typeof shellQuote {
  return launch.windows ? windowsQuote : shellQuote;
}

/** The server's own executable (and script), quoted. PowerShell reads a quoted first word as a
 *  string, not a command, so on Windows a quoted executable is given the call operator. */
function launchCommand(launch: LocalLaunch): string {
  const words = launch.command.map(launchQuote(launch)).join(" ");
  return launch.windows && /^['"]/.test(words) ? `& ${words}` : words;
}

/** The concrete `reliquary-tc elicit` invocation for one refused call: hash and tool always, vault,
 *  caller and state fingerprint when the error carried them. `--caller` matters: the CLI defaults
 *  it to `stdio`, and redemption refuses a token minted for a different caller than the one that
 *  made the call. `--state-fp` binds the minted token to the state THIS request was raised against:
 *  a blocked call repeated after its target changed records a newer fingerprint under the same
 *  (vault, args_hash, caller), and without the flag an earlier command would approve that newer
 *  state instead of drifting. */
export function renderElicitMintCommand(parts: MintParts): string {
  const launch = localLaunchForCaller(parts.caller);
  const quote = launch ? launchQuote(launch) : shellQuote;
  return mintLine(parts, launch ? launchCommand(launch) : "reliquary-tc", shellQuote, {
    target: launch?.target,
    quote,
  });
}

interface MintParts {
  hash: string;
  tool: string;
  vault?: string;
  caller?: string;
  stateFp?: string;
}

function mintLine(
  parts: MintParts,
  executable: string,
  quote: typeof shellQuote,
  config: { target: string | undefined; quote: typeof shellQuote },
): string {
  return (
    `${executable} elicit ` +
    `${renderFlag("--hash", parts.hash, quote)} ${renderFlag("--tool", parts.tool, quote)}` +
    (parts.vault !== undefined ? ` ${renderFlag("--vault", parts.vault, quote)}` : "") +
    (parts.caller !== undefined ? ` ${renderFlag("--caller", parts.caller, quote)}` : "") +
    (parts.stateFp !== undefined ? ` ${renderFlag("--state-fp", parts.stateFp, quote)}` : "") +
    (config.target !== undefined ? ` ${renderFlag("--config", config.target, config.quote)}` : "")
  );
}

/** Command Prompt groups with double quotes only, and has no call operator. */
function cmdQuote(value: string): string {
  return SAFE_BARE_ARG.test(value) ? value : `"${value.replaceAll('"', '\\"')}"`;
}

/** The same mint command spelled for Command Prompt, for a Windows launch whose printed line
 *  (which targets PowerShell) would not run there. Undefined when the one line serves both. */
function renderCmdMintCommand(parts: MintParts): string | undefined {
  const launch = localLaunchForCaller(parts.caller);
  if (!launch?.windows) return undefined;
  const line = mintLine(parts, launch.command.map(cmdQuote).join(" "), cmdQuote, {
    target: launch.target,
    quote: cmdQuote,
  });
  return line === renderElicitMintCommand(parts) ? undefined : line;
}

function partsFromDetails(details: Record<string, unknown> | undefined): MintParts | undefined {
  const { args_hash: hash, tool, vault, caller, state_fp: stateFp } = details ?? {};
  if (typeof hash !== "string" || typeof tool !== "string") return undefined;
  return {
    hash,
    tool,
    ...(typeof vault === "string" ? { vault } : {}),
    ...(typeof caller === "string" ? { caller } : {}),
    ...(typeof stateFp === "string" ? { stateFp } : {}),
  };
}

/** `renderElicitMintCommand` over an `elicit_required` error's `details` (`args_hash`, `tool`,
 *  and the optional `vault`/`caller`/`state_fp`), or undefined when either required part is missing. */
export function mintCommandFromDetails(
  details: Record<string, unknown> | undefined,
): string | undefined {
  const parts = partsFromDetails(details);
  return parts ? renderElicitMintCommand(parts) : undefined;
}

/** The Command Prompt spelling of `mintCommandFromDetails`, when it differs. */
export function cmdMintCommandFromDetails(
  details: Record<string, unknown> | undefined,
): string | undefined {
  const parts = partsFromDetails(details);
  return parts ? renderCmdMintCommand(parts) : undefined;
}
