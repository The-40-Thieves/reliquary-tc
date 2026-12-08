#!/usr/bin/env node
// managed-review-smoke: start deploy/compose.managed-review.yml against one image on Linux and
// check what the manual runs in deploy/managed-review.md observed. It needs Docker with Compose.
//
// Order: create the three volumes and a synthetic config, provision the stopped service with
// `auth as set-password` and `auth as vaults set`, start the template, run the administrative
// preflight and read the deployment marker from the running container, then check health 200,
// unauthenticated MCP 401, the review routes' own 404 on the inbox without a session, refusal of
// a second marked instance on the same volumes, and a clean stop.
//
// It signs nobody in and approves nothing: it stops before any human decision, and never passes
// `--yes`. Managed review stays off; a pass here is a startup and isolation smoke, not acceptance
// of the review flow. Everything it creates is removed, also after a failure, and the absence is
// checked.
//
// Every Docker call (and the preflight child process) goes through one runner, `run(file, args,
// { step, input, env, timeoutMs })`, so the tests replace it and need no Docker.
//
// Usage: node scripts/managed-review-smoke.mjs <image> [--revision <sha>] [--port N] [--timeout-ms N]
// Output: one JSON object on stdout (image, imageId, revision, ok, checks[]); progress on stderr.
// Exit: 0 every check passed; 1 a check failed; 2 usage.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nodeExecutable, trustedExecutable } from "./lib/trusted-exec.mjs";

const COMPOSE_FILE = fileURLToPath(
  new URL("../deploy/compose.managed-review.yml", import.meta.url),
);
const EXAMPLE_CONFIG = fileURLToPath(
  new URL("../deploy/config/managed-review.example.json", import.meta.url),
);
const PREFLIGHT = fileURLToPath(new URL("./managed-vault-deployment.mjs", import.meta.url));
const USAGE = "usage: managed-review-smoke.mjs IMAGE [--revision SHA] [--port N] [--timeout-ms N]";

const SERVICE = "reliquary-tc";
const CONFIG_IN_CONTAINER = "/config/reliquary-tc.config.json";
const VOLUME_KEYS = ["managed-root", "managed-vault", "managed-cache"];
const OPERATOR = "operator";
const REVISION_LABEL = "org.opencontainers.image.revision";
// The template is a managed review deployment only when the service runs with this.
const MARKER = "RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT=1";
// Prints one fixed word when the container was started with the marker. It compares each entry
// of the environment and prints none of them.
const MARKER_FORMAT = `{{range .Config.Env}}{{if eq . "${MARKER}"}}marked{{end}}{{end}}`;
// What the review routes answer without a session. A service started without the marker never
// registers them, so the same request gets the HTTP framework's plain 404 there.
const REVIEW_UNAVAILABLE = "Review unavailable";
// What a second marked service prints when the first one holds the vault lease.
const LEASE_REFUSAL = "managed review deployment: ownership lease unavailable";
// The image ships /data/vault and /data/cache, but the read-only parent volume must hold both
// mount points and the service must own the vault root, so do not rely on first-mount copying.
const PREPARE_VOLUMES =
  "mkdir -p /data/vault /data/cache && chown 1000:1000 /data /data/vault /data/cache";
const PULL_CAPABLE_MS = 300_000;

const HEALTH = { method: "GET", path: "/healthz" };
const MCP_UNAUTHENTICATED = {
  method: "POST",
  path: "/mcp",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "managed-review-smoke", version: "1" },
    },
  }),
};
const REVIEW_INBOX = { method: "GET", path: "/oauth/review" };

/** The checks of the result record, in the order they are reported. */
export const CHECKS = [
  "volumes-created",
  "provision-set-password",
  "provision-vaults-set",
  "service-started",
  "preflight",
  "health-200",
  "mcp-unauthenticated-401",
  "review-inbox-no-session-404",
  "second-instance-refused",
  "clean-shutdown",
  "cleanup",
];

export function parseArgs(argv) {
  const opts = { image: undefined, revision: undefined, port: 8765, timeoutMs: 120_000 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--revision") opts.revision = argv[++i];
    else if (arg === "--port") opts.port = Number(argv[++i]);
    else if (arg === "--timeout-ms") opts.timeoutMs = Number(argv[++i]);
    else if (arg.startsWith("-")) throw new Error(`unknown option ${arg}`);
    else opts.image = arg;
  }
  if (!opts.image) throw new Error(USAGE);
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65_535) {
    throw new Error("--port must be a TCP port number");
  }
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) {
    throw new Error("--timeout-ms must be a positive number");
  }
  return opts;
}

/** The real runner: one synchronous child process per call, executables from a trusted PATH. */
export function createRunner() {
  return (file, args, options = {}) =>
    spawnSync(file === "node" ? nodeExecutable() : trustedExecutable(file), args, {
      encoding: "utf8",
      timeout: options.timeoutMs ?? 120_000,
      maxBuffer: 16 * 1024 * 1024,
      input: options.input,
      env: { ...process.env, ...options.env },
    });
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const clip = (text, max = 300) =>
  String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

const lines = (text) =>
  String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

/** Why a command did not succeed, or undefined when it exited 0. */
function commandProblem(result) {
  if (result.error) {
    return `did not complete: ${clip(`${result.error.code ?? ""} ${result.error.message ?? ""}`)}`;
  }
  if (result.signal) return `was killed by ${result.signal}`;
  if (result.status !== 0) {
    return `exited ${result.status}: ${clip(result.stderr || result.stdout) || "no output"}`;
  }
  return undefined;
}

/** The JSON object in a command's stdout (compose may print other lines around it), or undefined. */
function parseJsonOutput(text) {
  const source = String(text ?? "");
  const start = source.indexOf("{");
  const end = source.lastIndexOf("}");
  if (start === -1 || end < start) return undefined;
  try {
    return JSON.parse(source.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

function createContext(options) {
  const project = `rtc-managed-smoke-${randomBytes(6).toString("hex")}`;
  const dir = mkdtempSync(join(tmpdir(), "rtc-managed-smoke-"));
  const configPath = join(dir, "reliquary-tc.config.json");
  const log = options.log ?? ((line) => process.stderr.write(line));
  const results = new Map();
  return {
    image: options.image,
    revision: options.revision ?? null,
    imageId: null,
    run: options.run ?? createRunner(),
    now: options.now ?? Date.now,
    sleep: options.sleep ?? sleepMs,
    timeoutMs: options.timeoutMs ?? 120_000,
    log,
    project,
    dir,
    configPath,
    env: {
      RELIQUARY_TC_MANAGED_IMAGE: options.image,
      RELIQUARY_TC_MANAGED_CONFIG: configPath,
      PORT: String(options.port ?? 8765),
    },
    volumes: VOLUME_KEYS.map((key) => `${project}_${key}`),
    secondName: `${project}-second`,
    vaultId: undefined,
    containerId: undefined,
    results,
    record(name, pass, detail) {
      const text = clip(detail, 400);
      results.set(name, { name, status: pass ? "pass" : "fail", detail: text });
      log(`${pass ? "ok" : "::error::managed review smoke failed:"} ${name}: ${text}\n`);
      return pass;
    },
  };
}

const docker = (ctx, step, args, options = {}) => ctx.run("docker", args, { step, ...options });

const compose = (ctx, step, args, options = {}) =>
  docker(ctx, step, ["compose", "-p", ctx.project, "-f", COMPOSE_FILE, ...args], {
    env: ctx.env,
    ...options,
  });

/** `auth as <command>` in a one-off container of the service, which is not running yet. */
const adminArgs = (...command) => [
  ...["run", "--rm", "--no-deps", "-T", SERVICE],
  ...["auth", "as", ...command],
];

/** The shipped example is the synthetic config: reserved `.invalid` origin, one vault, bundled AS. */
function writeConfig(ctx) {
  const config = JSON.parse(readFileSync(EXAMPLE_CONFIG, "utf8"));
  ctx.vaultId = config.vaults[0].id;
  // The container runs as uid 1000, which is not the runner's uid.
  chmodSync(ctx.dir, 0o755);
  writeFileSync(ctx.configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o644 });
}

function describeImage(ctx) {
  const format = '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}';
  const result = docker(ctx, "image-inspect", ["image", "inspect", "--format", format, ctx.image]);
  if (commandProblem(result)) return;
  const image = parseJsonOutput(result.stdout);
  ctx.imageId = image?.id ?? null;
  const labels = new Map(Object.entries(image?.labels ?? {}));
  ctx.revision ??= labels.get(REVISION_LABEL) ?? null;
}

function createVolumes(ctx) {
  const name = "volumes-created";
  for (const volume of ctx.volumes) {
    const problem = commandProblem(docker(ctx, "volume-create", ["volume", "create", volume]));
    if (problem) return ctx.record(name, false, `docker volume create ${problem}`);
  }
  const [root, vault, cache] = ctx.volumes;
  const args = ["run", "--rm", "--network", "none", "--user", "0:0", "--entrypoint", "sh"];
  args.push("--mount", `type=volume,src=${root},dst=/data`);
  args.push("--mount", `type=volume,src=${vault},dst=/data/vault`);
  args.push("--mount", `type=volume,src=${cache},dst=/data/cache`);
  args.push(ctx.image, "-c", PREPARE_VOLUMES);
  const problem = commandProblem(
    docker(ctx, "volume-prepare", args, { timeoutMs: PULL_CAPABLE_MS }),
  );
  if (problem) return ctx.record(name, false, `preparing the volumes ${problem}`);
  return ctx.record(name, true, "three local volumes created; mount points owned by 1000:1000");
}

function provisionPassword(ctx) {
  const name = "provision-set-password";
  const password = randomBytes(24).toString("base64url");
  const result = compose(
    ctx,
    "set-password",
    adminArgs("set-password", CONFIG_IN_CONTAINER, "--user", OPERATOR, "--stdin", "--json"),
    { input: `${password}\n`, timeoutMs: PULL_CAPABLE_MS },
  );
  const problem = commandProblem(result);
  if (problem) return ctx.record(name, false, `auth as set-password ${problem}`);
  const status = parseJsonOutput(result.stdout)?.status;
  if (status !== "claimed") {
    const got = JSON.stringify(status ?? null);
    return ctx.record(name, false, `expected status "claimed" on fresh volumes, got ${got}`);
  }
  return ctx.record(name, true, `account ${OPERATOR} claimed the authorization server`);
}

function provisionVaults(ctx) {
  const name = "provision-vaults-set";
  const target = ["--user", OPERATOR, "--config", CONFIG_IN_CONTAINER, "--json"];
  const set = compose(
    ctx,
    "vaults-set",
    adminArgs("vaults", "set", "--vaults", ctx.vaultId, ...target),
  );
  let problem = commandProblem(set);
  if (!problem && parseJsonOutput(set.stdout)?.applied !== true) {
    problem = "did not report applied: true";
  }
  if (problem) return ctx.record(name, false, `auth as vaults set ${problem}`);
  const show = compose(ctx, "vaults-show", adminArgs("vaults", "show", ...target));
  const showProblem = commandProblem(show);
  const vaults = showProblem ? undefined : parseJsonOutput(show.stdout)?.vaults;
  if (!Array.isArray(vaults) || vaults.length !== 1 || vaults[0] !== ctx.vaultId) {
    const got = showProblem ?? `reported ${JSON.stringify(vaults ?? null)}`;
    return ctx.record(name, false, `auth as vaults show ${got}, expected ["${ctx.vaultId}"]`);
  }
  return ctx.record(name, true, `account ${OPERATOR} is limited to vault ${ctx.vaultId}`);
}

function startService(ctx) {
  const name = "service-started";
  const up = compose(ctx, "service-up", ["up", "-d", "--no-build"], {
    timeoutMs: PULL_CAPABLE_MS,
  });
  const problem = commandProblem(up);
  if (problem) return ctx.record(name, false, `docker compose up ${problem}`);
  const listed = compose(ctx, "service-id", ["ps", "--all", "-q", SERVICE]);
  ctx.containerId = commandProblem(listed) ? undefined : lines(listed.stdout)[0];
  if (!ctx.containerId) {
    return ctx.record(name, false, "docker compose ps did not name the service container");
  }
  return ctx.record(name, true, `the template created container ${ctx.containerId.slice(0, 12)}`);
}

/** Why the administrative preflight did not pass, or undefined when it did. */
function shapeProblem(ctx) {
  const result = ctx.run("node", [PREFLIGHT, ctx.containerId, "--json"], { step: "preflight" });
  const report = parseJsonOutput(result.stdout);
  if (result.status === 0 && report?.ok === true) return undefined;
  const problems = Array.isArray(report?.problems) ? report.problems.join("; ") : "";
  const why = problems || report?.error || commandProblem(result) || "unreadable preflight output";
  return `managed-vault-deployment.mjs: ${why}`;
}

/** Why the running service is not a marked deployment, or undefined when it is. */
function markerProblem(ctx) {
  const args = ["container", "inspect", "--format", MARKER_FORMAT, ctx.containerId];
  const result = docker(ctx, "preflight-marker", args);
  const problem = commandProblem(result);
  if (problem) {
    return `the deployment marker ${MARKER} could not be read: docker container inspect ${problem}`;
  }
  if (result.stdout.trim() === "marked") return undefined;
  return `the running service does not have the deployment marker ${MARKER} in its environment`;
}

function runPreflight(ctx) {
  const name = "preflight";
  const shape = shapeProblem(ctx);
  const marker = markerProblem(ctx);
  // The marker first: it is the shorter line, and the detail is cut at 400 characters.
  const problems = [marker, shape].filter(Boolean);
  if (problems.length > 0) return ctx.record(name, false, problems.join("; "));
  const verified = "managed-vault-deployment.mjs verified the deployment shape";
  return ctx.record(name, true, `${verified}; the service runs with the deployment marker`);
}

/** One request from inside the service container, answered as `{ status, body }`. */
function probeScript(request) {
  return [
    `const q=${JSON.stringify(request)};`,
    "const c=new AbortController();const t=setTimeout(()=>c.abort(),8000);",
    'try{const r=await fetch("http://127.0.0.1:8765"+q.path,',
    '{method:q.method,headers:q.headers,body:q.body,redirect:"manual",signal:c.signal});',
    "process.stdout.write(JSON.stringify({status:r.status,body:(await r.text()).slice(0,200)}))}",
    "catch(e){process.stdout.write(JSON.stringify({status:0,body:String(e?.code??e?.name??e)}))}",
    "finally{clearTimeout(t)}",
  ].join("");
}

function httpProbe(ctx, step, request) {
  const args = ["exec", ctx.containerId, "bun", "-e", probeScript(request)];
  const result = docker(ctx, step, args, { timeoutMs: 30_000 });
  const problem = commandProblem(result);
  if (problem) return { status: 0, body: `docker exec ${problem}` };
  const answer = parseJsonOutput(result.stdout);
  return { status: Number(answer?.status) || 0, body: clip(answer?.body, 120) };
}

function serviceState(ctx) {
  const args = ["container", "inspect", "--format", "{{.State.Status}}", ctx.containerId];
  const result = docker(ctx, "service-state", args);
  return commandProblem(result) ? "unknown" : result.stdout.trim();
}

function waitForHealth(ctx) {
  const name = "health-200";
  const deadline = ctx.now() + ctx.timeoutMs;
  for (;;) {
    const state = serviceState(ctx);
    if (state !== "running") {
      return ctx.record(name, false, `the container is ${state} before /healthz answered 200`);
    }
    const last = httpProbe(ctx, "probe-health", HEALTH);
    if (last.status === 200) return ctx.record(name, true, "GET /healthz returned 200");
    if (ctx.now() >= deadline) {
      const got = `${last.status || "no response"} (${last.body})`;
      const detail = `GET /healthz did not return 200 in ${ctx.timeoutMs} ms: ${got}`;
      return ctx.record(name, false, detail);
    }
    ctx.sleep(1000);
  }
}

function expectStatus(ctx, name, step, request, expected) {
  const got = httpProbe(ctx, step, request);
  const line = `${request.method} ${request.path} returned ${got.status || "no response"}`;
  if (got.status === expected) return ctx.record(name, true, `${line} (${got.body})`);
  return ctx.record(name, false, `${line}, expected ${expected}: ${got.body}`);
}

/** The inbox without a session: a 404 that the review routes wrote, not one for a missing route. */
function reviewInbox(ctx) {
  const name = "review-inbox-no-session-404";
  const got = httpProbe(ctx, "probe-review", REVIEW_INBOX);
  const line = `GET ${REVIEW_INBOX.path} returned ${got.status || "no response"}`;
  if (got.status !== 404) return ctx.record(name, false, `${line}, expected 404: ${got.body}`);
  if (got.body === REVIEW_UNAVAILABLE) return ctx.record(name, true, `${line} (${got.body})`);
  const body = got.body ? `"${got.body}"` : "an empty body";
  const expected = `expected the review routes' own "${REVIEW_UNAVAILABLE}"`;
  const why = `the review routes are not registered, as on a service started without the deployment marker ${MARKER}`;
  return ctx.record(name, false, `${line} with ${body}, ${expected}: ${why}`);
}

function secondInstance(ctx) {
  const name = "second-instance-refused";
  const args = ["run", "--rm", "--no-deps", "-T", "--name", ctx.secondName, SERVICE];
  const result = compose(ctx, "second-instance", args, { timeoutMs: ctx.timeoutMs });
  if (result.error || result.signal) {
    const why = commandProblem(result);
    return ctx.record(name, false, `the second instance was not refused: it ${why}`);
  }
  if (result.status === 0) {
    return ctx.record(name, false, "the second instance exited 0 instead of being refused");
  }
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (!output.includes(LEASE_REFUSAL)) {
    const why = `exited ${result.status} without the lease refusal: ${clip(output)}`;
    return ctx.record(name, false, `the second instance ${why}`);
  }
  const first = httpProbe(ctx, "probe-health", HEALTH);
  if (first.status !== 200) {
    const got = `${first.status || "no response"} (${first.body})`;
    return ctx.record(name, false, `refused, but the first instance now answers ${got}`);
  }
  const passed = `exited ${result.status} with the lease refusal; the first instance still answers 200`;
  return ctx.record(name, true, passed);
}

function shutdown(ctx) {
  const name = "clean-shutdown";
  const stop = compose(ctx, "service-stop", ["stop", "--timeout", "30", SERVICE]);
  const problem = commandProblem(stop);
  if (problem) return ctx.record(name, false, `docker compose stop ${problem}`);
  const format = "{{.State.Status}} {{.State.ExitCode}}";
  const args = ["container", "inspect", "--format", format, ctx.containerId];
  const exit = docker(ctx, "service-exit", args);
  const state = commandProblem(exit) ?? exit.stdout.trim();
  if (state !== "exited 0") {
    return ctx.record(name, false, `after stop the container was "${state}", expected "exited 0"`);
  }
  return ctx.record(name, true, "docker compose stop ended the service with exit status 0");
}

function runChecks(ctx) {
  writeConfig(ctx);
  const volumes = createVolumes(ctx);
  describeImage(ctx);
  if (!volumes) return;
  if (provisionPassword(ctx)) provisionVaults(ctx);
  if (!startService(ctx)) return;
  runPreflight(ctx);
  if (waitForHealth(ctx)) {
    expectStatus(ctx, "mcp-unauthenticated-401", "probe-mcp", MCP_UNAUTHENTICATED, 401);
    reviewInbox(ctx);
    secondInstance(ctx);
  }
  shutdown(ctx);
}

/** The service log, on stderr, when something failed and there is a container to read. */
function dumpLogs(ctx) {
  const failed = [...ctx.results.values()].some((check) => check.status === "fail");
  if (!failed || !ctx.containerId) return;
  const logs = docker(ctx, "service-logs", ["logs", "--tail", "100", ctx.containerId]);
  ctx.log(`${logs.stdout ?? ""}${logs.stderr ?? ""}\n`);
}

function removeSecondInstance(ctx) {
  // Usually already gone (`run --rm`); it is still there when the run timed out.
  docker(ctx, "cleanup-second", ["rm", "-f", "-v", ctx.secondName]);
}

function removeStrays(ctx) {
  const filter = `label=com.docker.compose.project=${ctx.project}`;
  const listed = docker(ctx, "cleanup-list-containers", ["ps", "-aq", "--filter", filter]);
  const problem = commandProblem(listed);
  if (problem) return `listing ${problem}`;
  for (const id of lines(listed.stdout)) {
    docker(ctx, "cleanup-remove-container", ["rm", "-f", "-v", id]);
  }
  return undefined;
}

function removeVolumes(ctx) {
  const args = ["volume", "rm", "-f", ...ctx.volumes];
  return commandProblem(docker(ctx, "cleanup-volumes", args));
}

function verifyGone(ctx) {
  const label = `label=com.docker.compose.project=${ctx.project}`;
  const queries = [
    ["verify-containers", "containers", ["ps", "-aq", "--filter", label]],
    ["verify-volumes", "volumes", ["volume", "ls", "-q", "--filter", `name=${ctx.project}`]],
    ["verify-networks", "networks", ["network", "ls", "-q", "--filter", label]],
  ];
  const left = existsSync(ctx.dir) ? ["the temporary directory is still there"] : [];
  for (const [step, kind, args] of queries) {
    const result = docker(ctx, step, args);
    const problem = commandProblem(result);
    const count = lines(result.stdout).length;
    if (problem) left.push(`${kind} could not be listed (${problem})`);
    else if (count > 0) left.push(`${count} ${kind} left behind`);
  }
  return left.length > 0 ? left.join(", ") : undefined;
}

/** Remove everything the run created. Each step runs even when an earlier one failed or threw. */
function cleanup(ctx) {
  const down = ["down", "--volumes", "--remove-orphans", "--timeout", "10"];
  const actions = [
    ["reading the service log", () => dumpLogs(ctx)],
    ["removing the second instance", () => removeSecondInstance(ctx)],
    ["docker compose down", () => commandProblem(compose(ctx, "cleanup-down", down))],
    ["removing the project's containers", () => removeStrays(ctx)],
    ["docker volume rm", () => removeVolumes(ctx)],
    ["removing the temporary directory", () => rmSync(ctx.dir, { recursive: true, force: true })],
    ["checking that nothing is left", () => verifyGone(ctx)],
  ];
  const problems = [];
  for (const [label, action] of actions) {
    try {
      const problem = action();
      if (problem) problems.push(`${label}: ${problem}`);
    } catch (error) {
      problems.push(`${label} threw: ${clip(error?.message ?? error)}`);
    }
  }
  const removed = "containers, volumes, network and the synthetic config are gone (checked)";
  ctx.record("cleanup", problems.length === 0, problems.join("; ") || removed);
}

function buildRecord(ctx) {
  const notRun = "not run: an earlier step failed";
  const checks = CHECKS.map(
    (name) => ctx.results.get(name) ?? { name, status: "fail", detail: notRun },
  );
  const unexpected = ctx.results.get("smoke-run");
  if (unexpected) checks.push(unexpected);
  return {
    schema: 1,
    image: ctx.image,
    imageId: ctx.imageId,
    revision: ctx.revision,
    finishedAt: new Date().toISOString(),
    ok: checks.every((check) => check.status === "pass"),
    checks,
  };
}

/**
 * Run the smoke and return the result record. `options`: image, revision, port, timeoutMs, and the
 * seams `run` (the command runner), `now`, `sleep` and `log`.
 */
export function runSmoke(options) {
  const ctx = createContext(options);
  try {
    runChecks(ctx);
  } catch (error) {
    ctx.record("smoke-run", false, `unexpected error: ${clip(error?.message ?? error)}`);
  } finally {
    cleanup(ctx);
  }
  return buildRecord(ctx);
}

export function main(argv, io = {}) {
  const log = io.log ?? ((line) => process.stderr.write(line));
  const write = io.write ?? ((text) => process.stdout.write(text));
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    log(`${error.message}\n`);
    return 2;
  }
  const record = runSmoke({ ...opts, run: io.run, now: io.now, sleep: io.sleep, log });
  write(`${JSON.stringify(record)}\n`);
  return record.ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main(process.argv.slice(2));
}
