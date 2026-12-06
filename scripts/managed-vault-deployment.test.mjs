import assert from "node:assert/strict";
import { test } from "node:test";
import { checkManagedDeployment } from "./managed-vault-deployment.mjs";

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
