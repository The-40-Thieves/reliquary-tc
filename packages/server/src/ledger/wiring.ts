// Starting the ledger at boot: one anchorer over the vaults `ledger.vaults` names, each anchoring its
// write-provenance chain and the receipt chains of the boards hosted for it.
//
// Started after the transports, which hand the provenance recorder its signing key, and pushed as
// the last boot layer, so after a failed boot it closes first: its final anchor still has the bridges
// and cache.db. A running server closes the returned anchorer itself, from the transports' close.
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import type { Database } from "../db/types";
import type { ProvenanceRecorder } from "../provenance/recorder";
import type { M4Deps } from "../tools/m4/shared";
import type { OwnedLayer } from "../util/boot-helpers";
import type { VaultRegistry } from "../vault/registry";
import { Anchorer } from "./anchor";
import { openBoardChains } from "./board-receipts";
import { type LedgerChain, provenanceChain } from "./chains";
import { bridgeLedgerGit } from "./git";

export interface LedgerDeps {
  db: Database;
  vaultRegistry: Pick<VaultRegistry, "resolve">;
  bridges: { m4Deps: M4Deps };
  governance: { provenance?: ProvenanceRecorder };
  leaderElection?: { isLeader: () => boolean };
  log?: (message: string) => void;
}

/** Start anchoring when a `ledger` section is configured, and add its close to `layers`. */
export function startLedger(
  config: Pick<ServerConfig, "ledger" | "boards" | "cacheDir">,
  d: LedgerDeps,
  layers: OwnedLayer[],
): Anchorer | undefined {
  const ledger = config.ledger;
  if (ledger === undefined) return undefined;
  const log = d.log ?? ((m: string) => process.stderr.write(`${m}\n`));
  const recorder = d.governance.provenance;
  const boards = config.boards?.hosted ?? [];
  const skipped = boards.filter((b) => !ledger.vaults.includes(b.vault));
  if (recorder === undefined) {
    const left = skipped.length < boards.length ? "anchors only boards" : "has no chain to anchor";
    log(`[ledger] provenance is off (provenance.enabled), so the ledger ${left}`);
  }
  for (const b of skipped) {
    log(
      `[ledger] board ${b.id}: its vault ${b.vault} is not in ledger.vaults, so its receipts are not anchored`,
    );
  }
  const anchorer = new Anchorer({
    vaults: ledger.vaults.map((id) => {
      const vault = d.vaultRegistry.resolve(id);
      const chains: LedgerChain[] = recorder
        ? [
            provenanceChain({
              db: d.db,
              vaultId: vault.id,
              signer: () => recorder.currentSigner(),
              keys: () => recorder.keyResolver(),
            }),
          ]
        : [];
      return {
        id: vault.id,
        root: vault.root,
        async open() {
          const opened = await openBoardChains(config, vault.id);
          return { ...opened, chains: [...chains, ...opened.chains] };
        },
        git: () => bridgeLedgerGit(d.bridges.m4Deps, vault.id),
      };
    }),
    intervalMs: ledger.intervalMinutes * 60_000,
    log,
    ...(d.leaderElection ? { isLeader: d.leaderElection.isLeader } : {}),
  });
  anchorer.start();
  layers.push({ name: "ledger", close: () => anchorer.close() });
  return anchorer;
}
