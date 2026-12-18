// `reliquary-tc ledger verify`: the vault's ledger checked against the deployment's own cache.db and
// auth registry, read-only, exiting 1 when an anchored head is no longer in the chain.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openAuthRegistry } from "../src/auth/registry-open";
import { parseCliArgs } from "../src/cli/args";
import { run_auth } from "../src/cli/commands/auth";
import { run_ledger } from "../src/cli/commands/ledger";
import { resolveServeConfig } from "../src/cli/resolve-config";
import { openConfiguredDatabase } from "../src/db/open";
import { provisionCacheDb } from "../src/db/provision";
import { provenanceChain } from "../src/ledger/chains";
import { formatLine, ledgerMessage } from "../src/ledger/line";
import { registryKeyResolver, registrySignerSource } from "../src/provenance/signer";
import { appendProvenance } from "../src/provenance/store";
import { makeTempDir, rmTemp } from "./tmp";

const KEY = "test-only-secret-not-a-real-credential-0123456789";
const temps: string[] = [];
afterAll(() => {
  for (const d of temps.splice(0)) rmTemp(d);
});

let printed = "";
beforeEach(() => {
  printed = "";
  vi.spyOn(process.stdout, "write").mockImplementation((c) => {
    printed += String(c);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});
afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = undefined;
});

/** A deployment whose vault "team" has 3 signed provenance records and a ledger anchoring seq 3. */
async function anchoredDeployment() {
  const base = makeTempDir("ledger-cli-");
  temps.push(base);
  const vault = join(base, "team");
  mkdirSync(vault);
  const configPath = join(base, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      vaults: [{ id: "team", path: vault }],
      cacheDir: join(base, "cache"),
      auth: { mode: "jwt", jwtSecret: KEY },
    }),
  );
  await run_auth({ kind: "auth", sub: "rotate-key", configPath, alg: "EdDSA" } as never);
  const cfg = resolveServeConfig(configPath);
  const opened = await openAuthRegistry(cfg);
  const db = await openConfiguredDatabase(cfg, "cache.db");
  try {
    provisionCacheDb(db);
    const signer = registrySignerSource(opened.registry);
    for (let i = 1; i <= 3; i++) {
      appendProvenance(
        db,
        {
          vaultId: "team",
          ts: 1_900_000_000_000 + i,
          tool: "write_note",
          outcome: "ok",
          paths: [{ path: `note-${i}.md`, before: "absent", after: "b".repeat(64) }],
          pathsOmitted: 0,
          verified: { host: "h", server_version: "0" },
          unauthenticated: {},
          self_reported: {},
        },
        signer(),
      );
    }
    const chain = provenanceChain({
      db,
      vaultId: "team",
      signer,
      keys: () => registryKeyResolver(opened.registry.listKeys()),
    });
    const head = chain.head();
    if (head === undefined) throw new Error("no provenance head");
    const fields = {
      ts: "2026-12-18T00:00:00.000Z",
      chain: chain.chain,
      head_seq: head.seq,
      head_hash: head.hash,
    };
    const signed = chain.sign(ledgerMessage(fields));
    if (signed === undefined) throw new Error("no signer");
    mkdirSync(join(vault, ".reliquary"));
    writeFileSync(join(vault, ".reliquary", "ledger.jsonl"), formatLine({ ...fields, ...signed }));
  } finally {
    db.close?.();
    opened.close();
  }
  return { configPath, cfg };
}

const verify = async (configPath: string) => {
  printed = "";
  await run_ledger({ kind: "ledger", sub: "verify", vault: "team", configPath, json: false });
  return printed;
};

describe("ledger verify", () => {
  it("parses --vault, a positional config path and --json, and needs --vault", () => {
    expect(parseCliArgs(["ledger", "verify", "--vault", "team", "c.json", "--json"])).toEqual({
      kind: "ledger",
      sub: "verify",
      vault: "team",
      configPath: "c.json",
      json: true,
    });
    expect(parseCliArgs(["ledger", "verify", "c.json"])).toMatchObject({ kind: "error" });
    expect(parseCliArgs(["ledger", "anchor"])).toMatchObject({ kind: "error" });
  });

  it("passes an intact ledger and fails once the anchored record is rewritten", async () => {
    const d = await anchoredDeployment();
    expect(await verify(d.configPath)).toBe("vault team: 1 anchor checked: OK\n");
    expect(process.exitCode).toBeUndefined();

    const db = await openConfiguredDatabase(d.cfg, "cache.db");
    try {
      db.exec(`UPDATE write_provenance SET hash = '${"c".repeat(64)}' WHERE seq = 3`);
    } finally {
      db.close?.();
    }
    const out = await verify(d.configPath);
    expect(out).toContain("vault team: 1 anchor checked: FAILED");
    expect(out).toContain(
      "line 1 provenance:team: the chain's record at seq 3 is not the anchored one",
    );
    expect(process.exitCode).toBe(1);
  });
});
