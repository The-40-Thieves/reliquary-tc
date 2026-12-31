// The ledger's last anchor at shutdown: it runs once requests have ended, so the heads are final, and
// before the auth registry closes, which holds the signing key. The real buildServerRuntime writes
// it here; only the git bridge is a fake, and each close under test also records when it ran.
import { join } from "node:path";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openAuthRegistry } from "../src/auth/registry-open";
import { generateSigningKey } from "../src/auth/signing-keys";
import { withReadOnlyAcl } from "../src/cli/commands/rerun";
import { provisionCacheDb } from "../src/db/provision";
import { type LedgerGit, type LedgerStatus, readLedger } from "../src/ledger/anchor";
import { inspectLedger } from "../src/ledger/inspect";
import { LEDGER_PATH, parseLedger } from "../src/ledger/line";
import type { CallerContext } from "../src/mcp/registry";
import { MetricsRecorder } from "../src/metrics/registry";
import { buildServerRuntime, type ServerRuntime } from "../src/runtime/server-runtime";
import { closeLedgerWithin } from "../src/runtime/shutdown-phase";
import { wireTransports } from "../src/runtime/transport-wiring";
import { Scheduler } from "../src/scheduler/scheduler";
import { openMemoryDb } from "./helpers";
import { stallTimeout } from "./stall-timeouts";
import { makeTempDir, rmTemp } from "./tmp";

const seen = vi.hoisted(() => ({
  events: [] as string[],
  failHttpClose: false,
  git: undefined as unknown,
}));

vi.mock("../src/transports/http", () => ({
  startHttp: async () => ({
    port: 1,
    close: async () => {
      seen.events.push("http");
      if (seen.failHttpClose) throw new Error("http close failed");
    },
  }),
}));
vi.mock("../src/metrics/endpoint", () => ({
  startMetricsEndpoint: async () => ({
    port: 2,
    close: async () => void seen.events.push("metrics"),
  }),
}));
vi.mock("../src/runtime/stdio-wiring", () => ({
  startStdioServing: () => ({
    initialized: new Promise<void>(() => {}),
    close: async () => void seen.events.push("stdio"),
  }),
}));
vi.mock("../src/auth/oauth-db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/auth/oauth-db")>();
  return {
    ...actual,
    openOauthDb: async (cfg: Parameters<typeof actual.openOauthDb>[0]) => {
      const opened = await actual.openOauthDb(cfg);
      const close = () => {
        seen.events.push("oauth.db");
        opened.close();
      };
      return { ...opened, close };
    },
  };
});
vi.mock("../src/auth/registry-open", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/auth/registry-open")>();
  return {
    ...actual,
    openAuthRegistry: async (...args: Parameters<typeof actual.openAuthRegistry>) => {
      const opened = await actual.openAuthRegistry(...args);
      const close = () => {
        seen.events.push("registry");
        opened.close();
      };
      return { ...opened, close };
    },
  };
});
vi.mock("../src/ledger/git", () => ({ bridgeLedgerGit: () => seen.git }));

const dirs: string[] = [];
const runtimes: ServerRuntime[] = [];
const dbs: ReturnType<typeof openMemoryDb>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const r of runtimes.splice(0)) await r.close("test");
  for (const db of dbs.splice(0)) db.close();
  for (const d of dirs.splice(0)) {
    try {
      rmTemp(d);
    } catch {
      // A still-open sqlite handle can make Windows refuse the unlink; the assertions already ran.
    }
  }
  seen.events.length = 0;
  seen.failHttpClose = false;
  seen.git = undefined;
});

const tmp = (prefix: string): string => {
  const d = makeTempDir(prefix);
  dirs.push(d);
  return d;
};

const memoryDb = () => {
  const db = openMemoryDb();
  dbs.push(db);
  return db;
};

/** Keeps stderr out of the test output, and returns the lines written to it. */
function captureStderr(): string[] {
  const lines: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((c) => {
    lines.push(String(c));
    return true;
  });
  return lines;
}

/** A jwt HTTP server's config over an empty vault, with the authorization server and /metrics on. */
function serverConfig(ledger: boolean, stdio = false) {
  const vaultDir = tmp("ledger-stop-vault-");
  const config = ServerConfigSchema.parse({
    vaults: [{ id: "main", path: vaultDir }],
    cacheDir: tmp("ledger-stop-cache-"),
    // An empty-vault lifecycle test must not download a model.
    embeddings: { provider: "ollama", model: "test-model", dimensions: 8 },
    auth: {
      mode: "jwt",
      jwtSecret: "test-only-secret-not-a-real-credential-0123456789",
      resource: "https://vault.example.com/mcp",
      as: { enabled: true, issuer: "https://vault.example.com" },
    },
    transports: { stdio, http: { enabled: true } },
    observability: { prometheus: { enabled: true } },
    ...(ledger ? { ledger: { vaults: ["main"], intervalMinutes: 1440 } } : {}),
  });
  return { config, vaultDir };
}

type Config = ReturnType<typeof serverConfig>["config"];

const wire = (config: Config) =>
  wireTransports({
    config,
    version: "t",
    registry: {},
    vaultRegistry: {},
    db: memoryDb(),
    firstVaultId: "main",
    acl: {},
    jobQueue: {},
    metrics: new MetricsRecorder(),
  } as unknown as Parameters<typeof wireTransports>[0]);

/** A git bridge that answers at once and records each call. */
const answeringGit: LedgerGit = {
  status: async () => {
    seen.events.push("status");
    return { staged: [], changed: [], stagedOutside: 0 };
  },
  stage: async (p) => void seen.events.push(`stage ${p}`),
  commit: async (m) => void seen.events.push(`commit ${m}`),
};

/** The real runtime over a deployment that holds a signing key. */
async function boot(ledger: boolean) {
  const { config, vaultDir } = serverConfig(ledger);
  const opened = await openAuthRegistry(config);
  opened.registry.rotateKey({
    alg: "EdDSA",
    graceSeconds: 0,
    generated: await generateSigningKey("EdDSA"),
  });
  opened.close();
  const runtime = await buildServerRuntime(config, join(vaultDir, "config.json"));
  runtimes.push(runtime);
  seen.events.length = 0;
  return { config, vaultDir, runtime };
}

async function write(runtime: ServerRuntime, path: string) {
  const db = memoryDb();
  provisionCacheDb(db);
  const ctx: CallerContext = {
    caller: "ledger-shutdown-test",
    authenticated: true,
    grantedScopes: new Set(["*"]),
    vaultId: "main",
    db,
  };
  const res = await runtime.registry.dispatch(
    "write_note",
    { vault: "main", path, content: "text" },
    ctx,
  );
  expect(res.ok).toBe(true);
}

const ledgerLines = (vaultDir: string) => parseLedger(readLedger(vaultDir)).lines;

describe("closing the transports with a step before the keys close", () => {
  it("runs the step after the listeners close and before oauth.db and the registry close", async () => {
    captureStderr();
    const wiring = await wire(serverConfig(false).config);
    await wiring.close({ beforeKeysClose: async () => void seen.events.push("step") });
    expect(seen.events).toEqual(["http", "metrics", "step", "oauth.db", "registry"]);
  });

  it("runs the step when a listener fails to close, and closes the keys when the step fails", async () => {
    captureStderr();
    seen.failHttpClose = true;
    const wiring = await wire(serverConfig(false).config);
    const closing = wiring.close({
      beforeKeysClose: async () => {
        seen.events.push("step");
        throw new Error("step failed");
      },
    });
    await expect(closing).rejects.toThrow("step failed");
    expect(seen.events).toEqual(["http", "metrics", "step", "oauth.db", "registry"]);
  });

  it("closes the same handles in the same order without a step", async () => {
    captureStderr();
    const wiring = await wire(serverConfig(false).config);
    await wiring.close();
    expect(seen.events).toEqual(["http", "metrics", "oauth.db", "registry"]);
  });
});

describe("waiting for the ledger to close", () => {
  it("logs one line, gives the ledger up and returns when it takes longer than the limit", async () => {
    const lines = captureStderr();
    const abandon = vi.fn();
    await closeLedgerWithin({ close: () => new Promise<void>(() => {}), abandon }, 20);
    expect(abandon).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([
      "[ledger] the last anchor did not finish within 20 ms; shutting down without waiting for it\n",
    ]);
  });

  it("logs nothing when the ledger closes in time, or when there is none", async () => {
    const lines = captureStderr();
    const close = vi.fn(async () => {});
    const abandon = vi.fn();
    await closeLedgerWithin({ close, abandon }, 1000);
    await closeLedgerWithin(undefined, 1000);
    expect(close).toHaveBeenCalledTimes(1);
    expect(abandon).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });
});

describe("the last anchor of a stopping server", { timeout: stallTimeout(30_000) }, () => {
  it("anchors a write made just before close, once, under the key the registry holds", async () => {
    captureStderr();
    seen.git = answeringGit;
    const { config, vaultDir, runtime } = await boot(true);
    await write(runtime, "late.md");
    expect(ledgerLines(vaultDir)).toEqual([]);

    await runtime.close("test");
    expect(ledgerLines(vaultDir)).toMatchObject([{ chain: "provenance:main", head_seq: 1 }]);
    expect(seen.events).toEqual([
      "http",
      "metrics",
      // Asked twice: for lines an earlier process left, and again right before the stage.
      "status",
      "status",
      `stage ${LEDGER_PATH}`,
      "commit reliquary-tc: anchor provenance:main@1",
      "oauth.db",
      "registry",
    ]);

    await runtime.close("test again");
    expect(ledgerLines(vaultDir)).toHaveLength(1);
    expect(await inspectLedger(config, "main")).toMatchObject({
      ok: true,
      report: { checked: 1, issues: [] },
    });
  });

  it("ends the stdio transport before the last anchor", async () => {
    captureStderr();
    seen.git = answeringGit;
    const { config, vaultDir } = serverConfig(true, true);
    const runtime = await buildServerRuntime(config, join(vaultDir, "config.json"));
    runtimes.push(runtime);
    await runtime.start();
    seen.events.length = 0;
    await runtime.close("test");
    expect(seen.events.filter((e) => e !== "http" && e !== "metrics").slice(0, 2)).toEqual([
      "stdio",
      "status",
    ]);
  });

  it("stops the scheduler before it waits for the last anchor", async () => {
    captureStderr();
    seen.git = answeringGit;
    const { runtime } = await boot(true);
    const stop = vi.spyOn(Scheduler.prototype, "stop");
    seen.git = {
      ...answeringGit,
      status: async () => {
        seen.events.push(`stop calls: ${stop.mock.calls.length}`);
        return { staged: [], changed: [], stagedOutside: 0 };
      },
    };
    await runtime.close("test");
    expect(seen.events).toContain("stop calls: 1");
  });

  it("makes a stop signal wait for a close that the end of stdin began", async () => {
    captureStderr();
    let answer: () => void = () => {};
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const { vaultDir, runtime } = await boot(true);
    seen.git = {
      ...answeringGit,
      status: async () => {
        await answered;
        return { staged: [], changed: [], stagedOutside: 0 };
      },
    };
    await write(runtime, "late.md");
    const first = runtime.close("transport:stdio-eof");
    setTimeout(answer, 50);
    // The signal handler exits the process as soon as this settles.
    await runtime.close("signal:SIGTERM");
    expect(ledgerLines(vaultDir)).toHaveLength(1);
    expect(seen.events.at(-1)).toBe("registry");
    await first;
  });

  it("anchors nothing when an observe-mode rerun closes its runtime over the real vault", async () => {
    captureStderr();
    seen.git = answeringGit;
    const { config, vaultDir, runtime } = await boot(false);
    await write(runtime, "pending.md");
    await runtime.close("test");
    seen.events.length = 0;
    const observed = withReadOnlyAcl({
      ...config,
      ledger: { vaults: ["main"], intervalMinutes: 1440 },
    });
    const rerun = await buildServerRuntime(observed, join(vaultDir, "config.json"));
    runtimes.push(rerun);
    await rerun.close("rerun complete");
    expect(readLedger(vaultDir)).toBe("");
    expect(seen.events).toEqual(["http", "metrics", "oauth.db", "registry"]);
  });

  it("waits 5 seconds for a silent git bridge, and does nothing more when it answers later", async () => {
    const lines = captureStderr();
    const anchorLog = () => lines.filter((l) => /^\[(ledger|provenance)\]/.test(l));
    let answer: (s: LedgerStatus) => void = () => {};
    const status = new Promise<LedgerStatus>((resolve) => {
      answer = resolve;
    });
    seen.git = { ...answeringGit, status: () => status };
    const { vaultDir, runtime } = await boot(true);
    await write(runtime, "late.md");
    const started = performance.now();
    await runtime.close("test");
    expect(performance.now() - started).toBeGreaterThan(4_500);
    const oneLine = [
      "[ledger] the last anchor did not finish within 5000 ms; shutting down without waiting for it\n",
    ];
    expect(anchorLog()).toEqual(oneLine);

    answer({ staged: [], changed: [], stagedOutside: 0 });
    await new Promise((resolve) => setImmediate(resolve));
    expect(anchorLog()).toEqual(oneLine);
    expect(seen.events).toEqual(["http", "metrics", "oauth.db", "registry"]);
    expect(ledgerLines(vaultDir)).toEqual([]);
  });

  it("writes no ledger and asks no git bridge without a ledger section", async () => {
    const lines = captureStderr();
    seen.git = answeringGit;
    const { vaultDir, runtime } = await boot(false);
    await write(runtime, "late.md");
    await runtime.close("test");
    expect(seen.events).toEqual(["http", "metrics", "oauth.db", "registry"]);
    expect(readLedger(vaultDir)).toBe("");
    expect(lines.filter((l) => l.includes("[ledger]"))).toEqual([]);
  });
});
