// The scheduler jobs a marked managed-review runtime registers, held to an explicit list.
//
// The runtime is the real composition root built from the deployment template with the marker
// set. Every `scheduler.register(...)` call made while it builds is recorded, and the names must
// equal ALLOWED exactly: a job added to the wiring, or one that a config default starts to enable,
// fails here until someone decides whether a hosted review deployment should run it.
//
// Limits. This is the set of registered names, not what each job does when it runs, and not the
// job kinds that "job-queue-runner" drains from the queue. The template is checked against test
// directories and write ownership is a test switch (managed-marked-runtime-mocks.ts).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ServerRuntime } from "../src/runtime/server-runtime";
import { Scheduler } from "../src/scheduler/scheduler";
import {
  buildMarkedRuntime,
  type MarkedSite,
  makeMarkedSite,
  markedConfig,
} from "./managed-marked-runtime-fixture";

vi.mock("../src/runtime/managed-review-config", async (importOriginal) =>
  (await import("./managed-marked-runtime-mocks")).templateCheckAtTestPaths(await importOriginal()),
);
vi.mock("../src/runtime/managed-review-ownership", async () =>
  (await import("./managed-marked-runtime-mocks")).ownershipFromTestSwitch(),
);

/** Every job the deployment template may register, sorted. Add a name only with a reason. */
const ALLOWED: readonly string[] = [
  "activation-recompute",
  "episode-evaluation",
  "goal-expiry",
  "job-queue-runner",
  "maintenance-sweep",
  "memory-orphan-sweep",
  "morgiana-spool-sweep",
  "note-quality-enqueue",
];

let site: MarkedSite | undefined;
let runtime: ServerRuntime | undefined;
/** Names passed to Scheduler.register while the marked runtime built, in call order. */
let jobs: string[] = [];

// One build for the file: a second marked build in the same process fails its audit startup.
beforeAll(async () => {
  const register = vi.spyOn(Scheduler.prototype, "register");
  site = makeMarkedSite();
  runtime = await buildMarkedRuntime(markedConfig(site));
  jobs = register.mock.calls.map(([spec]) => spec.name);
});

afterAll(async () => {
  await runtime?.close("test cleanup");
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  site?.cleanup();
});

describe("marked runtime: scheduler jobs", () => {
  it("registers exactly the allowlisted jobs from the deployment template", () => {
    expect(jobs.length).toBeGreaterThan(0);
    expect([...jobs].sort()).toEqual(ALLOWED);
  });

  it("registers each job once", () => {
    expect(new Set(jobs).size).toBe(jobs.length);
  });
});
