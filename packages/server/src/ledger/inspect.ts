// Verify a vault's ledger from the installation's config: read `.reliquary/ledger.jsonl`, open
// cache.db and the databases of the vault's hosted boards read-only, read the auth registry's keys
// (every state: a retired key still vouches for the anchors it signed) and run verifyLedger against
// the vault's provenance chain and its boards' receipts. Changes no record. Only the anchors of a
// chain the config does not name are unknown: without cache.db the vault's own provenance anchors
// fail, and so does a configured board that cannot be read.
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { probeAuthRegistry } from "../auth/registry-open";
import { openConfiguredDatabase } from "../db/open";
import { registryKeyResolver } from "../provenance/signer";
import { errorMessage } from "../util/errors";
import { readLedger } from "./anchor";
import { openBoardChains } from "./board-receipts";
import { type LedgerChain, type OpenedChains, provenanceChain } from "./chains";
import { type ParsedLedger, parseLedger } from "./line";
import { type LedgerReport, verifyLedger } from "./verify";

export interface LedgerInspection {
  vault: string;
  /** `lost`: the auth registry was initialised but its keys are gone, so no signature can be
   *  checked and the caller must refuse rather than report a verdict. */
  registry: "ok" | "uninitialised" | "lost";
  registryDetail?: string;
  report: LedgerReport;
  ok: boolean;
}

/** With no cache.db, the vault's own provenance anchors cannot be checked: each one is an issue,
 *  not an unknown chain, so a deleted database never reads as a passing ledger. */
function uncheckable(ledger: ParsedLedger, chain: string, report: LedgerReport): void {
  for (const a of ledger.lines) {
    if (a.chain !== chain) continue;
    report.issues.push({
      line: a.line,
      chain,
      problem: "cache.db is missing, so this anchor cannot be checked against the chain",
    });
  }
  known(report, chain);
}

function known(report: LedgerReport, chain: string): void {
  report.unknown = Object.fromEntries(Object.entries(report.unknown).filter(([c]) => c !== chain));
}

/** A configured board that cannot be read, or whose last receipt cannot be anchored, is an issue
 *  whether or not the ledger holds an anchor of it. */
function reportBoards({ chains, unreadable }: OpenedChains, report: LedgerReport): void {
  for (const { chain, why } of unreadable) {
    const anchors = report.unknown[chain];
    const unchecked = anchors === undefined ? "" : `, so its anchors (${anchors}) are not checked`;
    report.issues.push({ chain, problem: `${why}${unchecked}` });
    known(report, chain);
  }
  for (const c of chains) {
    try {
      c.head();
    } catch (e) {
      report.issues.push({ chain: c.chain, problem: errorMessage(e) });
    }
  }
}

export async function inspectLedger(
  cfg: Pick<ServerConfig, "cacheDir" | "db" | "auth" | "vaults" | "boards">,
  vaultId: string,
): Promise<LedgerInspection> {
  const vault = cfg.vaults.find((v) => v.id === vaultId);
  if (vault === undefined) throw new Error(`vault ${JSON.stringify(vaultId)} is not configured`);
  const probe = await probeAuthRegistry(cfg);
  const registry =
    probe.health.state === "lost"
      ? "lost"
      : probe.health.state === "uninitialised"
        ? "uninitialised"
        : "ok";
  const resolveKey = registryKeyResolver(probe.keys ?? []);
  const ledger = parseLedger(readLedger(vault.path));
  const chains = new Map<string, LedgerChain>();
  const dbPath = join(cfg.cacheDir, "cache.db");
  const db = existsSync(dbPath)
    ? await openConfiguredDatabase(cfg, "cache.db", { readonly: true })
    : undefined;
  let boards: OpenedChains | undefined;
  try {
    boards = await openBoardChains(cfg, vaultId);
    for (const c of boards.chains) chains.set(c.chain, c);
    if (db !== undefined) {
      const chain = provenanceChain({
        db,
        vaultId,
        signer: () => undefined,
        keys: () => resolveKey,
      });
      chains.set(chain.chain, chain);
    }
    // One read transaction, so every anchor is checked against the same snapshot of the chain.
    db?.exec("BEGIN");
    try {
      const report = verifyLedger(ledger, chains);
      if (db === undefined) uncheckable(ledger, `provenance:${vaultId}`, report);
      reportBoards(boards, report);
      return {
        vault: vaultId,
        registry,
        ...(probe.health.state === "lost" ? { registryDetail: probe.health.detail } : {}),
        report,
        ok: registry !== "lost" && report.issues.length === 0,
      };
    } finally {
      db?.exec("COMMIT");
    }
  } finally {
    boards?.close();
    db?.close?.();
  }
}
