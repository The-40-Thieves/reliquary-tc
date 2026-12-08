// Tests for scripts/managed-review-smoke.mjs. Every Docker call goes through one injected runner,
// so these run with a fake and no Docker; the real containers are ci-docker's job.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { CHECKS, createRunner, main, parseArgs, runSmoke } from "./managed-review-smoke.mjs";

const IMAGE = "reliquary-tc:ci";
const IMAGE_ID = `sha256:${"a".repeat(64)}`;
const CONTAINER = "c".repeat(64);
const LEASE_REFUSAL = "fatal: managed review deployment: ownership lease unavailable\n";
const MARKER = "RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT=1";
// What a service answers on a path it never registered: the review routes are not there.
const PLAIN_404 = "404 Not Found";

const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
const fail = (status, stderr = "") => ({ status, stdout: "", stderr });
const probe = (status, body = "") => ok(JSON.stringify({ status, body }));
// Output the test does not read.
const quiet = () => undefined;

const HAPPY = {
  "image-inspect": ok(
    `${JSON.stringify({ id: IMAGE_ID, labels: { "org.opencontainers.image.revision": "abc123" } })}\n`,
  ),
  "volume-create": ok(),
  "volume-prepare": ok(),
  "set-password": ok('{"user":"operator","status":"claimed"}\n'),
  "vaults-set": ok(`${JSON.stringify({ user: "operator", after: ["managed"], applied: true })}\n`),
  "vaults-show": ok(`${JSON.stringify({ user: "operator", vaults: ["managed"] })}\n`),
  "service-up": ok(),
  "service-id": ok(`${CONTAINER}\n`),
  "service-state": ok("running\n"),
  preflight: ok('{"ok":true,"problems":[]}\n'),
  "preflight-marker": ok("marked\n"),
  "probe-health": probe(200, '{"status":"ok"}'),
  "probe-mcp": probe(401, "unauthorized"),
  "probe-review": probe(404, "Review unavailable"),
  "second-instance": fail(1, LEASE_REFUSAL),
  "service-stop": ok(),
  "service-exit": ok("exited 0\n"),
  "service-logs": ok("log line\n"),
  "cleanup-second": fail(1, "No such container"),
  "cleanup-down": ok(),
  "cleanup-list-containers": ok(""),
  "cleanup-remove-container": ok(),
  "cleanup-volumes": ok(),
  "verify-containers": ok(""),
  "verify-volumes": ok(""),
  "verify-networks": ok(""),
};

/** A runner that answers by step name and records every call. */
function fakeRunner(overrides = {}) {
  const calls = [];
  const replies = new Map([...Object.entries(HAPPY), ...Object.entries(overrides)]);
  const run = (file, args, options = {}) => {
    const call = { file, args, options };
    calls.push(call);
    const reply = replies.get(options.step);
    if (reply === undefined) throw new Error(`fake runner: unexpected step ${options.step}`);
    return typeof reply === "function" ? reply(call) : reply;
  };
  return { run, calls };
}

function smoke(overrides, options = {}) {
  const runner = fakeRunner(overrides);
  let clock = 0;
  const record = runSmoke({
    image: IMAGE,
    run: runner.run,
    now: () => clock,
    sleep: (ms) => {
      clock += ms;
    },
    log: quiet,
    timeoutMs: 5000,
    ...options,
  });
  return { record, calls: runner.calls };
}

const steps = (calls) => calls.map((call) => call.options.step);
const checkOf = (record, name) => record.checks.find((check) => check.name === name);
const configPathOf = (calls) =>
  calls.find((call) => call.options.step === "service-up" || call.options.step === "cleanup-down")
    .options.env.RELIQUARY_TC_MANAGED_CONFIG;

function assertCleanedUp(calls) {
  for (const step of ["cleanup-down", "cleanup-volumes", "verify-containers", "verify-volumes"]) {
    assert.ok(steps(calls).includes(step), `cleanup step ${step} did not run`);
  }
  assert.equal(existsSync(configPathOf(calls)), false, "the synthetic config was left behind");
}

test("the happy path passes every check and reports the image and revision", () => {
  const { record, calls } = smoke();
  assert.equal(record.ok, true, JSON.stringify(record.checks));
  assert.equal(record.image, IMAGE);
  assert.equal(record.imageId, IMAGE_ID);
  assert.equal(record.revision, "abc123");
  assert.deepEqual(
    record.checks.map((check) => check.name),
    CHECKS,
  );
  for (const check of record.checks) {
    assert.equal(check.status, "pass", `${check.name}: ${check.detail}`);
    assert.equal(typeof check.detail, "string");
  }
  assertCleanedUp(calls);
});

test("an explicit revision wins over the image label, and a missing label reports null", () => {
  assert.equal(smoke({}, { revision: "deadbeef" }).record.revision, "deadbeef");
  const unlabelled = ok(`${JSON.stringify({ id: IMAGE_ID, labels: null })}\n`);
  assert.equal(smoke({ "image-inspect": unlabelled }).record.revision, null);
});

test("the service is provisioned before it starts and shut down before cleanup", () => {
  const order = steps(smoke().calls);
  const at = (step) => order.indexOf(step);
  assert.ok(at("volume-create") < at("volume-prepare"));
  assert.ok(at("volume-prepare") < at("set-password"));
  assert.ok(at("set-password") < at("vaults-set"));
  assert.ok(at("vaults-show") < at("service-up"));
  assert.ok(at("service-up") < at("preflight"));
  assert.ok(at("service-up") < at("preflight-marker"));
  assert.ok(at("preflight-marker") < at("probe-health"));
  assert.ok(at("preflight") < at("second-instance"));
  assert.ok(at("second-instance") < at("service-stop"));
  assert.ok(at("service-stop") < at("cleanup-down"));
  assert.equal(order.filter((step) => step === "volume-create").length, 3);
});

test("the synthetic config is the managed example and exists while the service runs", () => {
  let seen;
  const { calls } = smoke({
    "service-up": (call) => {
      seen = JSON.parse(readFileSync(call.options.env.RELIQUARY_TC_MANAGED_CONFIG, "utf8"));
      return ok();
    },
  });
  assert.equal(seen.securityProfile, "hardened");
  assert.deepEqual(seen.vaults, [{ id: "managed", path: "/data/vault", mode: "headless" }]);
  assert.equal(seen.auth.as.enabled, true);
  assertCleanedUp(calls);
});

test("every compose call names the image and config through the environment", () => {
  const { calls } = smoke();
  const compose = calls.filter((call) => call.args[0] === "compose");
  assert.ok(compose.length >= 6);
  for (const call of compose) {
    assert.equal(call.file, "docker");
    assert.equal(call.options.env.RELIQUARY_TC_MANAGED_IMAGE, IMAGE);
    assert.ok(call.options.env.RELIQUARY_TC_MANAGED_CONFIG);
    assert.ok(call.args.some((arg) => arg.endsWith("compose.managed-review.yml")));
  }
});

test("the operator password goes over stdin, never argv, and nothing is confirmed with --yes", () => {
  const { calls, record } = smoke();
  const setPassword = calls.find((call) => call.options.step === "set-password");
  const password = setPassword.options.input.trimEnd();
  assert.ok(password.length >= 12);
  assert.ok(setPassword.args.includes("--stdin"));
  for (const call of calls) {
    assert.equal(call.args.includes("--yes"), false);
    assert.equal(
      call.args.some((arg) => arg.includes(password)),
      false,
    );
  }
  assert.equal(JSON.stringify(record).includes(password), false);
  const vaultsSet = calls.find((call) => call.options.step === "vaults-set");
  const tail = vaultsSet.args.slice(vaultsSet.args.indexOf("auth"));
  assert.deepEqual(tail.slice(0, 4), ["auth", "as", "vaults", "set"]);
  assert.ok(tail.includes("managed"));
});

test("the preflight runs the repository script in JSON mode against the service container", () => {
  const preflight = smoke().calls.find((call) => call.options.step === "preflight");
  assert.equal(preflight.file, "node");
  assert.ok(preflight.args[0].endsWith("managed-vault-deployment.mjs"));
  assert.deepEqual(preflight.args.slice(1), [CONTAINER, "--json"]);
});

const timedOut = {
  status: null,
  stdout: "",
  stderr: "",
  error: { code: "ETIMEDOUT", message: "spawnSync docker ETIMEDOUT" },
};

const FAILURES = [
  ["volumes-created", "volume-create", fail(1, "no space left on device")],
  ["volumes-created", "volume-prepare", fail(1, "chown failed")],
  ["provision-set-password", "set-password", fail(1, "auth.as is not enabled")],
  ["provision-set-password", "set-password", ok('{"user":"operator","status":"updated"}\n')],
  ["provision-set-password", "set-password", ok("not json\n")],
  ["provision-vaults-set", "vaults-set", fail(1, "no enabled account named operator")],
  ["provision-vaults-set", "vaults-set", ok('{"user":"operator","applied":false}\n')],
  ["provision-vaults-set", "vaults-show", ok('{"user":"operator","vaults":null}\n')],
  ["service-started", "service-up", fail(1, "pull access denied")],
  ["service-started", "service-id", ok("\n")],
  [
    "preflight",
    "preflight",
    {
      status: 1,
      stdout: '{"ok":false,"problems":["root filesystem is not read-only"]}\n',
      stderr: "",
    },
  ],
  ["preflight", "preflight", fail(2, "Managed deployment inspection unavailable")],
  ["preflight", "preflight-marker", ok("\n")],
  ["preflight", "preflight-marker", fail(1, "No such container")],
  ["health-200", "probe-health", probe(503, "starting")],
  ["health-200", "service-state", ok("exited\n")],
  ["mcp-unauthenticated-401", "probe-mcp", probe(200, "{}")],
  ["review-inbox-no-session-404", "probe-review", probe(200, "a page")],
  ["review-inbox-no-session-404", "probe-review", probe(200, "Review unavailable")],
  ["review-inbox-no-session-404", "probe-review", probe(404, PLAIN_404)],
  ["review-inbox-no-session-404", "probe-review", probe(404, "")],
  ["review-inbox-no-session-404", "probe-review", probe(429, "Review temporarily unavailable")],
  ["second-instance-refused", "second-instance", ok("ready\n")],
  ["second-instance-refused", "second-instance", fail(1, "fatal: some other startup error\n")],
  ["second-instance-refused", "second-instance", timedOut],
  ["clean-shutdown", "service-stop", fail(1, "cannot stop")],
  ["clean-shutdown", "service-exit", ok("exited 137\n")],
  ["cleanup", "verify-containers", ok(`${CONTAINER}\n`)],
  ["cleanup", "verify-volumes", ok("leftover-volume\n")],
  ["cleanup", "verify-networks", ok("leftover-network\n")],
];

for (const [check, step, reply] of FAILURES) {
  test(`${check} fails when ${step} answers ${JSON.stringify(reply).slice(0, 60)}, and cleanup still runs`, () => {
    const { record, calls } = smoke({ [step]: reply });
    assert.equal(record.ok, false);
    const failed = checkOf(record, check);
    assert.equal(failed.status, "fail", JSON.stringify(record.checks));
    assert.ok(failed.detail.length > 0);
    assert.ok(failed.detail.length <= 400);
    assertCleanedUp(calls);
  });
}

test("a failed preflight names its problems in the detail", () => {
  const reply = {
    status: 1,
    stdout: '{"ok":false,"problems":["root filesystem is not read-only"]}\n',
    stderr: "",
  };
  const { record } = smoke({ preflight: reply });
  assert.match(checkOf(record, "preflight").detail, /root filesystem is not read-only/);
});

test("the preflight reads the marker from the running container without printing its environment", () => {
  const { record, calls } = smoke();
  const marker = calls.find((call) => call.options.step === "preflight-marker");
  assert.ok(marker, "the preflight did not look for the deployment marker");
  assert.equal(marker.file, "docker");
  assert.deepEqual(marker.args.slice(0, 3), ["container", "inspect", "--format"]);
  assert.equal(marker.args.at(-1), CONTAINER);
  const format = marker.args[3];
  assert.ok(format.includes(`"${MARKER}"`), format);
  assert.ok(format.includes(".Config.Env"), format);
  // The template compares each entry and prints a fixed word, never an entry itself.
  assert.equal(format.includes("{{.}}"), false, format);
  assert.equal(format.includes("json"), false, format);
  assert.match(checkOf(record, "preflight").detail, /deployment marker/);
});

test("a service started without the deployment marker fails the preflight, which names the marker", () => {
  for (const reply of [ok(""), ok("\n"), ok("unmarked\n")]) {
    const { record } = smoke({ "preflight-marker": reply });
    const preflight = checkOf(record, "preflight");
    assert.equal(preflight.status, "fail", preflight.detail);
    assert.ok(preflight.detail.includes(MARKER), preflight.detail);
    assert.equal(/verified the deployment shape/.test(preflight.detail), false, preflight.detail);
  }
});

test("a marker that could not be read fails the preflight and says so", () => {
  const { record } = smoke({ "preflight-marker": fail(1, "No such container") });
  const preflight = checkOf(record, "preflight");
  assert.equal(preflight.status, "fail", preflight.detail);
  assert.ok(preflight.detail.includes(MARKER), preflight.detail);
  assert.match(preflight.detail, /No such container/);
});

test("a wrong shape and a missing marker are both named by the preflight", () => {
  const shape = {
    status: 1,
    stdout: '{"ok":false,"problems":["root filesystem is not read-only"]}\n',
    stderr: "",
  };
  const { record } = smoke({ preflight: shape, "preflight-marker": ok("") });
  const { detail } = checkOf(record, "preflight");
  assert.ok(detail.includes(MARKER), detail);
  assert.match(detail, /root filesystem is not read-only/);
});

test("the review inbox passes only on the review routes' own 404", () => {
  const inbox = (reply) =>
    checkOf(smoke({ "probe-review": reply }).record, "review-inbox-no-session-404");
  for (const body of ["Review unavailable", "Review unavailable\n"]) {
    const passed = inbox(probe(404, body));
    assert.equal(passed.status, "pass", passed.detail);
    assert.match(passed.detail, /Review unavailable/);
  }
});

test("a plain 404 from a service without the review routes fails the inbox check and names the marker", () => {
  const inbox = (reply) =>
    checkOf(smoke({ "probe-review": reply }).record, "review-inbox-no-session-404");
  for (const body of [PLAIN_404, "", "Not Found", "Review temporarily unavailable"]) {
    const failed = inbox(probe(404, body));
    assert.equal(failed.status, "fail", `${JSON.stringify(body)}: ${failed.detail}`);
    assert.ok(failed.detail.includes(MARKER), failed.detail);
    assert.match(failed.detail, /Review unavailable/);
  }
  assert.ok(inbox(probe(404, PLAIN_404)).detail.includes(PLAIN_404));
});

test("an unmarked stack fails the preflight, the review inbox and the second instance", () => {
  const { record, calls } = smoke({
    "preflight-marker": ok(""),
    "probe-review": probe(404, PLAIN_404),
    "second-instance": ok("ready\n"),
  });
  assert.equal(record.ok, false);
  const failed = record.checks.filter((check) => check.status === "fail").map((c) => c.name);
  assert.deepEqual(failed, ["preflight", "review-inbox-no-session-404", "second-instance-refused"]);
  assertCleanedUp(calls);
});

test("a second instance that is refused must leave the first one healthy", () => {
  let probes = 0;
  const { record } = smoke({
    "probe-health": () => (++probes === 1 ? probe(200) : probe(0, "ConnectionRefused")),
  });
  assert.equal(checkOf(record, "second-instance-refused").status, "fail");
  assert.match(checkOf(record, "second-instance-refused").detail, /first instance/);
});

test("health is polled until the deadline and then fails", () => {
  let probes = 0;
  const { record } = smoke({
    "probe-health": () => {
      probes += 1;
      return probe(0, "ConnectionRefused");
    },
  });
  assert.ok(probes > 1);
  assert.equal(checkOf(record, "health-200").status, "fail");
});

test("health passes once the service answers after a slow start", () => {
  let probes = 0;
  const { record } = smoke({
    "probe-health": () => (++probes < 3 ? probe(0, "ConnectionRefused") : probe(200)),
  });
  assert.equal(record.ok, true, JSON.stringify(record.checks));
});

test("checks that depend on a failed step are reported as not run, never as passed", () => {
  const { record, calls } = smoke({ "service-up": fail(1, "boom") });
  for (const name of [
    "preflight",
    "health-200",
    "mcp-unauthenticated-401",
    "review-inbox-no-session-404",
    "second-instance-refused",
    "clean-shutdown",
  ]) {
    assert.equal(checkOf(record, name).status, "fail");
    assert.match(checkOf(record, name).detail, /^not run/);
  }
  assert.equal(steps(calls).includes("second-instance"), false);
  assertCleanedUp(calls);
});

test("cleanup runs and the record is still produced when the runner throws", () => {
  const { record, calls } = smoke({
    "service-up": () => {
      throw new Error("docker: not found in a trusted PATH directory");
    },
  });
  assert.equal(record.ok, false);
  assert.match(checkOf(record, "smoke-run").detail, /not found in a trusted PATH/);
  assert.deepEqual(
    record.checks.slice(0, CHECKS.length).map((check) => check.name),
    CHECKS,
  );
  assertCleanedUp(calls);
});

test("a failing cleanup command does not stop the remaining cleanup", () => {
  const { record, calls } = smoke({
    "cleanup-down": () => {
      throw new Error("compose crashed");
    },
  });
  assert.equal(checkOf(record, "cleanup").status, "fail");
  assert.ok(steps(calls).includes("cleanup-volumes"));
  assert.equal(existsSync(configPathOf(calls)), false);
});

test("containers the project left behind are removed one by one", () => {
  const { calls } = smoke({ "cleanup-list-containers": ok("stray1\nstray2\n") });
  const removed = calls
    .filter((call) => call.options.step === "cleanup-remove-container")
    .map((call) => call.args.at(-1));
  assert.deepEqual(removed, ["stray1", "stray2"]);
});

test("parseArgs reads the image and options and refuses bad input", () => {
  assert.deepEqual(parseArgs(["img@sha256:abc"]), {
    image: "img@sha256:abc",
    revision: undefined,
    port: 8765,
    timeoutMs: 120_000,
  });
  const parsed = parseArgs(["img", "--revision", "abc", "--port", "9000", "--timeout-ms", "5"]);
  assert.deepEqual(parsed, { image: "img", revision: "abc", port: 9000, timeoutMs: 5 });
  assert.throws(() => parseArgs([]), /usage/);
  assert.throws(() => parseArgs(["img", "--nope"]), /unknown option/);
  assert.throws(() => parseArgs(["img", "--port", "0"]), /--port/);
  assert.throws(() => parseArgs(["img", "--timeout-ms", "x"]), /--timeout-ms/);
  assert.throws(() => parseArgs(["-img"]), /unknown option/);
});

test("main prints exactly one JSON object on stdout and exits by the result", () => {
  const io = (overrides) => {
    const out = [];
    let clock = 0;
    const code = main([IMAGE, "--timeout-ms", "3000"], {
      run: fakeRunner(overrides).run,
      write: (text) => out.push(text),
      log: quiet,
      now: () => clock,
      sleep: (ms) => {
        clock += ms;
      },
    });
    return { code, out };
  };
  const passed = io({});
  assert.equal(passed.code, 0);
  assert.equal(passed.out.length, 1);
  assert.match(passed.out[0], /^\{.*\}\n$/);
  assert.equal(JSON.parse(passed.out[0]).ok, true);
  const failed = io({ "probe-mcp": probe(200) });
  assert.equal(failed.code, 1);
  assert.equal(JSON.parse(failed.out[0]).ok, false);
});

test("main exits 2 on a usage error without touching Docker", () => {
  const runner = fakeRunner();
  const logged = [];
  const code = main([], { run: runner.run, write: quiet, log: (line) => logged.push(line) });
  assert.equal(code, 2);
  assert.equal(runner.calls.length, 0);
  assert.match(logged.join(""), /usage/);
});

test("the real runner passes stdin and extra environment to the child and reports its exit", () => {
  const script =
    'process.stdout.write(process.env.SMOKE_RUNNER_TEST+require("node:fs").readFileSync(0,"utf8"));process.exit(3)';
  const result = createRunner()("node", ["-e", script], {
    step: "test",
    input: "from stdin",
    env: { SMOKE_RUNNER_TEST: "from env, " },
  });
  assert.equal(result.status, 3);
  assert.equal(result.stdout, "from env, from stdin");
});
