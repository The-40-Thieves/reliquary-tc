import assert from "node:assert/strict";
import { test } from "node:test";
import { checkManagedDeployment, main } from "./managed-vault-deployment.mjs";

const mount = { Type: "volume", Name: "managed-vault", Destination: "/data/vault", RW: true };
const cache = { Type: "volume", Name: "managed-cache", Destination: "/data/cache", RW: true };
const root = { Type: "volume", Name: "managed-root", Destination: "/data", RW: false };
const volume = () => ({ driver: "local", scope: "local", options: null });
const fixture = () => ({
  container: {
    id: "writer",
    running: true,
    user: "1000:1000",
    readOnlyRoot: true,
    privileged: false,
    capDrop: ["ALL"],
    securityOpt: ["no-new-privileges:true"],
    mounts: [
      mount,
      cache,
      root,
      { Type: "bind", Destination: "/config/reliquary-tc.config.json", RW: false },
    ],
  },
  volumes: { "managed-vault": volume(), "managed-cache": volume(), "managed-root": volume() },
  attachments: [{ id: "writer", mounts: [mount, cache, root] }],
});

test("accepts the managed deployment shape including a read-only observer", () => {
  const input = fixture();
  input.attachments.push({ id: "reader", mounts: [{ ...mount, RW: false }] });
  assert.deepEqual(checkManagedDeployment(input), []);
});

test("reports ordinary deployment misconfiguration without including mount details", () => {
  const input = fixture();
  input.container.readOnlyRoot = false;
  input.container.mounts = input.container.mounts.map((m) =>
    m.Destination === "/data/vault" ? { ...m, Type: "bind" } : m,
  );
  const problems = checkManagedDeployment(input);
  assert.ok(problems.includes("root filesystem is not read-only"));
  assert.ok(problems.includes("managed vault must be one writable named volume"));
});

test("requires exclusive writable volume attachment", () => {
  const input = fixture();
  input.attachments.push({ id: "other-service", mounts: [mount] });
  assert.ok(checkManagedDeployment(input).includes("another container has a writable attachment"));
});

test("refuses a named volume backed by custom host storage", () => {
  const input = fixture();
  input.volumes["managed-vault"].options = { type: "none", o: "bind" };
  assert.ok(checkManagedDeployment(input).includes("volume is not an ordinary local volume"));
});

test("keeps the private state volume inaccessible to read-only observers", () => {
  const input = fixture();
  input.attachments.push({ id: "reader", mounts: [{ ...cache, RW: false }] });
  assert.ok(
    checkManagedDeployment(input).includes("another container has a private state attachment"),
  );
});

function runMain(args, inspect) {
  const out = [];
  const err = [];
  const code = main(args, {
    inspect,
    log: (line) => out.push(line),
    error: (line) => err.push(line),
  });
  return { code, out, err };
}

test("prints the same text as before when --json is not given", () => {
  assert.deepEqual(
    runMain(["service"], () => []),
    {
      code: 0,
      out: ["Managed deployment shape verified at inspection time; approval is not enabled."],
      err: [],
    },
  );
  assert.deepEqual(
    runMain(["service"], () => ["root filesystem is not read-only"]),
    { code: 1, out: [], err: ["Managed deployment: root filesystem is not read-only"] },
  );
  const unavailable = runMain(["service"], () => {
    throw new Error("docker missing");
  });
  assert.deepEqual(unavailable, {
    code: 2,
    out: [],
    err: ["Managed deployment inspection unavailable"],
  });
});

test("--json prints one object on stdout and keeps the exit codes", () => {
  const passed = runMain(["service", "--json"], (name) => {
    assert.equal(name, "service");
    return [];
  });
  assert.deepEqual(passed, { code: 0, out: ['{"ok":true,"problems":[]}'], err: [] });
  const failed = runMain(["--json", "service"], () => ["service is not running"]);
  assert.equal(failed.code, 1);
  assert.deepEqual(failed.err, []);
  assert.deepEqual(JSON.parse(failed.out[0]), { ok: false, problems: ["service is not running"] });
  const unavailable = runMain(["service", "--json"], () => {
    throw new Error("docker missing");
  });
  assert.equal(unavailable.code, 2);
  assert.deepEqual(JSON.parse(unavailable.out[0]), {
    ok: false,
    problems: [],
    error: "inspection unavailable",
  });
});

test("refuses a bad container name or an unknown flag before inspecting", () => {
  const never = () => assert.fail("inspected");
  assert.equal(runMain([], never).code, 2);
  assert.equal(runMain(["a", "b"], never).code, 2);
  assert.equal(runMain(["service", "--verbose"], never).code, 2);
  assert.equal(runMain(["bad name"], never).code, 2);
});
