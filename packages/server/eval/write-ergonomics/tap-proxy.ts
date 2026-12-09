// A logging stdio proxy between a REAL MCP client and the reliquary-tc server.
//
// The client (Claude Code / Codex) spawns THIS as its MCP server; it spawns the real server and
// forwards newline-delimited JSON-RPC both ways. It exists for two reasons the clients cannot give
// us themselves:
//   1. a client-independent record of every tools/call with its error code and latency, so the two
//      clients' friction is measured the same way;
//   2. a mid-task hook: after the Nth matching tool response, mutate a vault file BEFORE the
//      response reaches the client. The client cannot act on a note it has just read until it has
//      the response, so this is how "the note changes underneath the model" is simulated without
//      racing it (the CAS / prev_hash path).
//
// Env: TAP_LOG (jsonl path), TAP_SERVER (JSON array: command + args), TAP_VAULT (vault root, for
// hooks), TAP_HOOK (JSON HookSpec, optional), TAP_RAW=1 (also log every raw line, e.g. elicitation). Never forwards anything it did not receive; it only
// ever MUTATES THE VAULT through the hook.
// TAP_ALLOW (JSON array of tool names, optional; the agent eval's arms): the client is shown only
// those tools, and a call to any other tool is refused here and never reaches the server.
import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export interface HookSpec {
  /** Regex over the effective tool name (the capability name under the triad facade). */
  afterTool: string;
  /** Fire only when args.path equals this. */
  path?: string;
  /** Fire on the Nth matching response (default 1). */
  nth?: number;
  /** Vault-relative file to mutate, and how. */
  file: string;
  appendText?: string;
  replace?: { find: string; with: string };
}

type Json = Record<string, unknown>;

/** The domain meta-tools `toolFacade.mode: "domain"` advertises (the registry's TOOL_DOMAINS plus the
 *  `other` sink). The harness test pins this set to the registry's, so a new domain cannot slip past. */
export const DOMAIN_TOOLS: ReadonlySet<string> = new Set([
  "notes",
  "metadata",
  "links",
  "search",
  "vault",
  "attachments",
  "structured",
  "workspace",
  "automation",
  "git",
  "knowledge",
  "docs",
  "admin",
  "other",
]);

/** `call_capability` carries the real tool in params.arguments.name, a domain meta-tool in
 *  params.arguments.action; flat mode names it directly. `via` is what the client actually called. */
export function effectiveCall(params: Json | undefined): {
  tool: string;
  args: Json;
  via: string;
} {
  const name = String(params?.name ?? "");
  const a = (params?.arguments ?? {}) as Json;
  if (name === "call_capability")
    return { tool: String(a.name ?? ""), args: (a.args ?? {}) as Json, via: name };
  if (DOMAIN_TOOLS.has(name) && typeof a.action === "string")
    return { tool: a.action, args: (a.args ?? {}) as Json, via: name };
  return { tool: name, args: a, via: name };
}

/** `afterTool` is a REGEX over the effective tool name (the pre-registered hooks use `^(read_|get_)`);
 *  an earlier cut compared it with `===`, so the hook never fired and the concurrent-edit trials were
 *  not exercised (the runner flags those `notExercised`). An ERRORED call never counts: it returned
 *  no note content, so firing on it (a first read that failed validation on the missing `vault`) wrote
 *  the external edit BEFORE the model's first successful read and the hash it then sent was fresh. */
export function hookMatches(h: HookSpec, tool: string, args: Json, isError = false): boolean {
  return (
    !isError && new RegExp(h.afterTool).test(tool) && (h.path === undefined || args.path === h.path)
  );
}

export function applyHook(vault: string, h: HookSpec): void {
  const p = join(vault, h.file);
  if (h.appendText !== undefined) {
    appendFileSync(p, h.appendText);
    return;
  }
  if (h.replace) {
    const cur = readFileSync(p, "utf8");
    if (!cur.includes(h.replace.find)) throw new Error(`hook find text absent from ${h.file}`);
    writeFileSync(
      p,
      cur.replace(h.replace.find, () => h.replace?.with ?? ""),
    );
  }
}

/** TAP_ALLOW as a set. Absent means no filter; `[]` means the client is shown no tool at all. */
export function parseAllow(raw: string | undefined): ReadonlySet<string> | undefined {
  if (raw === undefined) return undefined;
  let names: unknown;
  try {
    names = JSON.parse(raw);
  } catch {
    names = undefined;
  }
  if (!Array.isArray(names) || !names.every((n) => typeof n === "string"))
    throw new Error("TAP_ALLOW must be a JSON array of tool names");
  return new Set(names as string[]);
}

/** A tools/list result with only the allowed tools left in it; every other field is kept. */
export function filterToolsList(result: Json, allow: ReadonlySet<string>): Json {
  if (!Array.isArray(result.tools)) return result;
  const tools = (result.tools as Json[]).filter((t) => allow.has(String(t.name)));
  return { ...result, tools };
}

/** The proxy's own answer to a call for a tool outside the allow list. */
export function refusal(id: unknown, name: string): Json {
  return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${name}` } };
}

/** Listings an allow-listed client gets as empty: notes are also MCP resources, and an arm must not
 *  reach the vault around its tools. */
const EMPTY_LISTS: ReadonlyMap<string, Json> = new Map([
  ["resources/list", { resources: [] }],
  ["resources/templates/list", { resourceTemplates: [] }],
  ["prompts/list", { prompts: [] }],
]);

/** Under an allow list: the answer to a request the proxy must not forward, or undefined when the
 *  request may go to the server. `blocked` names what was refused, for the log. */
export function gate(
  m: Json,
  allow: ReadonlySet<string>,
): { response: Json; blocked?: string } | undefined {
  if (m.id === undefined || typeof m.method !== "string") return undefined;
  if (m.method === "tools/call") {
    const name = String((m.params as Json | undefined)?.name ?? "");
    return allow.has(name) ? undefined : { response: refusal(m.id, name), blocked: name };
  }
  const empty = EMPTY_LISTS.get(m.method);
  if (empty !== undefined) return { response: { jsonrpc: "2.0", id: m.id, result: empty } };
  if (!m.method.startsWith("resources/") && !m.method.startsWith("prompts/")) return undefined;
  const error = { code: -32601, message: `Method not found: ${m.method}` };
  return { response: { jsonrpc: "2.0", id: m.id, error }, blocked: `<${m.method}>` };
}

function main(): void {
  const log = process.env.TAP_LOG ?? "tap.jsonl";
  const allow = parseAllow(process.env.TAP_ALLOW);
  const server = JSON.parse(process.env.TAP_SERVER ?? "[]") as string[];
  const vault = process.env.TAP_VAULT ?? "";
  const hook = process.env.TAP_HOOK ? (JSON.parse(process.env.TAP_HOOK) as HookSpec) : undefined;
  const emit = (o: Json): void =>
    appendFileSync(log, `${JSON.stringify({ t: Date.now(), ...o })}\n`);
  const [cmd, ...args] = server;
  if (!cmd) throw new Error("TAP_SERVER is empty");
  const child: ChildProcess = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
  child.stderr?.on("data", (d: Buffer) => {
    appendFileSync(`${log}.stderr`, d);
  });

  const pending = new Map<
    string | number,
    { tool: string; args: Json; sent: number; via?: string }
  >();
  const listRequests = new Set<string | number>();
  let matched = 0;
  let fired = false;

  const raw = process.env.TAP_RAW === "1";
  createInterface({ input: process.stdin }).on("line", (line) => {
    if (raw) emit({ dir: "raw-c2s", line: line.slice(0, 700) });
    try {
      const m = JSON.parse(line) as Json;
      const refused = allow ? gate(m, allow) : undefined;
      if (refused) {
        if (refused.blocked) emit({ dir: "blocked", tool: refused.blocked, method: m.method });
        process.stdout.write(`${JSON.stringify(refused.response)}\n`);
        return;
      }
      if (m.method === "initialize") {
        emit({
          dir: "c2s",
          method: "initialize",
          clientInfo: (m.params as Json | undefined)?.clientInfo,
        });
      } else if (m.method === "tools/call" && m.id !== undefined) {
        const { tool, args: a, via } = effectiveCall(m.params as Json);
        pending.set(m.id as string | number, { tool, args: a, sent: Date.now(), via });
        // Under an allow list the request is logged too: a call that never returns is still a call.
        if (allow) emit({ dir: "sent", tool });
      } else if (m.method === "tools/list" && m.id !== undefined) {
        pending.set(m.id as string | number, { tool: "<tools/list>", args: {}, sent: Date.now() });
        listRequests.add(m.id as string | number);
      }
    } catch {
      /* forward anyway */
    }
    child.stdin?.write(`${line}\n`);
  });
  process.stdin.on("end", () => child.stdin?.end());

  createInterface({ input: child.stdout as NodeJS.ReadableStream }).on("line", (received) => {
    let line = received;
    if (raw) emit({ dir: "raw-s2c", line: line.slice(0, 700) });
    try {
      const m = JSON.parse(line) as Json;
      const p = m.id !== undefined ? pending.get(m.id as string | number) : undefined;
      if (p) {
        pending.delete(m.id as string | number);
        const isList = listRequests.delete(m.id as string | number);
        if (allow !== undefined && isList && m.result !== undefined) {
          m.result = filterToolsList(m.result as Json, allow);
          line = JSON.stringify(m);
        }
        const result = (m.result ?? {}) as Json;
        const filtered = allow !== undefined && isList && Array.isArray(result.tools);
        const failed = result.isError === true || m.error !== undefined;
        const sc = result.structuredContent as Json | undefined;
        const text = JSON.stringify(result.content ?? "");
        emit({
          dir: "s2c",
          tool: p.tool,
          via: p.via,
          toolCount: Array.isArray(result.tools) ? result.tools.length : undefined,
          toolNames: filtered ? (result.tools as Json[]).map((t) => String(t.name)) : undefined,
          args: p.args,
          ms: Date.now() - p.sent,
          isError: failed,
          code: typeof sc?.code === "string" ? sc.code : undefined,
          recovery: typeof sc?.recovery === "string" ? sc.recovery : undefined,
          bytes: Buffer.byteLength(line),
          text: text.slice(0, 1500),
        });
        if (
          hook &&
          !fired &&
          hookMatches(hook, p.tool, p.args, failed) &&
          ++matched >= (hook.nth ?? 1)
        ) {
          fired = true;
          applyHook(vault, hook);
          emit({ dir: "hook", file: hook.file, afterTool: hook.afterTool });
        }
      }
    } catch (e) {
      emit({ dir: "proxy-error", error: String(e) });
    }
    process.stdout.write(`${line}\n`);
  });
  child.on("exit", (code) => process.exit(code ?? 0));
  for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => child.kill(s));
}

if ((import.meta as unknown as { main?: boolean }).main) main();
