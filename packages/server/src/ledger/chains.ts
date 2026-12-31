// The chains a vault's ledger anchors. A chain gives its current head, the hash it holds at a seq
// (so the verifier can check an old anchor), and signs and checks anchors with its own key.
import { boardKeyId, signWithBoardSeed, verifyBoardSignature } from "../auth/board-keys";
import type { Database } from "../db/types";
import type { KeyResolver, ProvenanceSigner } from "../provenance/signer";
import { verifyMessage } from "../provenance/signer";
import { checkHead } from "../provenance/store";
import { type LedgerLine, ledgerMessage } from "./line";

export interface ChainHead {
  seq: number;
  hash: string;
}

/** What a chain holds at a seq: its hash, `pruned` for a record retention removed, or `missing`
 *  for a seq past the chain's end. */
export type ChainRecord = { hash: string } | "pruned" | "missing";

export interface LedgerChain {
  /** `provenance:<vault>` or `board:<id>`. */
  readonly chain: string;
  /** Which of the chain's anchors in the ledger is its last, or undefined when it has none. Throws
   *  why that cannot be said. */
  lastAnchor(anchors: readonly LedgerLine[]): ChainHead | undefined;
  /** The head to anchor, or undefined when there is none. `last` is the chain's last anchor: a
   *  board's head that does not follow from it is not given. Throws why no head can be given. */
  head(last?: ChainHead): ChainHead | undefined;
  recordAt(seq: number): ChainRecord;
  /** Sign an anchor, or undefined when the chain's key is not available. */
  sign(message: string): { kid: string; sig: string } | undefined;
  /** Whether `sig` over `message` is this chain's key at work. */
  verify(kid: string, message: string, sig: string): boolean;
}

/** Chains opened for one round or one check. */
export interface OpenedChains {
  chains: LedgerChain[];
  /** Chains that could not be opened, each with the reason. */
  unreadable: { chain: string; why: string }[];
  /** Never throws. */
  close(): void;
}

const headOf = (a: LedgerLine | undefined): ChainHead | undefined =>
  a && { seq: a.head_seq, hash: a.head_hash };

export interface ProvenanceChainOptions {
  db: Database;
  vaultId: string;
  /** The provenance signer the next record would use. */
  signer: () => ProvenanceSigner | undefined;
  /** Every registry key in any state, by kid: a rotated-out key still vouches for its anchors. */
  keys: () => KeyResolver | undefined;
}

/** A vault's write-provenance chain. Its head is anchored only when `checkHead` finds no fault, so
 *  the ledger never vouches for a head the provenance verifier would refuse. */
export function provenanceChain(o: ProvenanceChainOptions): LedgerChain {
  return {
    chain: `provenance:${o.vaultId}`,
    // It only tells whether the head moved: a rebuilt cache.db starts a new chain.
    lastAnchor: (anchors) => headOf(anchors.at(-1)),
    head() {
      const view = checkHead(o.db, o.vaultId, o.signer());
      if (view.fault !== undefined || view.tip.seq === 0) return undefined;
      return { seq: view.tip.seq, hash: view.tip.hash };
    },
    recordAt(seq) {
      const row = o.db
        .prepare("SELECT hash FROM write_provenance WHERE vault_id = ? AND seq = ?")
        .get(o.vaultId, seq) as { hash: string } | undefined;
      if (row) return { hash: row.hash };
      const head = o.db
        .prepare(
          "SELECT head_seq, pruned_seq, pruned_hash FROM write_provenance_heads WHERE vault_id = ?",
        )
        .get(o.vaultId) as
        | { head_seq: number; pruned_seq: number; pruned_hash: string }
        | undefined;
      if (head === undefined || seq > head.head_seq) return "missing";
      if (seq === head.pruned_seq) return { hash: head.pruned_hash };
      return seq < head.pruned_seq ? "pruned" : "missing";
    },
    sign(message) {
      const s = o.signer();
      return s ? { kid: s.kid, sig: s.sign(message) } : undefined;
    },
    verify(kid, message, sig) {
      const jwk = o.keys()?.(kid);
      return jwk !== undefined && verifyMessage(jwk, message, sig);
    },
  };
}

/** A board's receipts, as the ledger reads them. */
export interface BoardReceipts {
  /** The last receipt, or undefined for a board with none. Throws unless `key` signed it. */
  head(key: string): ChainHead | undefined;
  recordAt(seq: number): ChainRecord;
}

/** The most signatures `lastAnchor` checks, as the server does nothing else meanwhile. */
export const MAX_ANCHOR_CHECKS = 100;

/** A hosted board's receipt chain, anchored with `seed`, the board's own key. An anchor verifies only
 *  under the key the board holds now: a board key never changes (design 0004, section 5). */
export function boardChain(o: {
  board: string;
  seed: Uint8Array;
  receipts: BoardReceipts;
}): LedgerChain {
  const key = boardKeyId(o.seed);
  const verify: LedgerChain["verify"] = (kid, message, sig) =>
    kid === key && verifyBoardSignature(kid, message, sig);
  return {
    chain: `board:${o.board}`,
    // The highest one the board's key signed, wherever it is in the file; no other line counts.
    // Looked for from the highest down, so that usually one signature is checked.
    lastAnchor(anchors) {
      if (anchors.length === 0) return undefined;
      const own = anchors.filter((a) => a.kid === key).sort((a, b) => b.head_seq - a.head_seq);
      const last = own
        .slice(0, MAX_ANCHOR_CHECKS)
        .find((a) => verify(a.kid, ledgerMessage(a), a.sig));
      if (last !== undefined) return headOf(last);
      throw new Error(
        own.length > MAX_ANCHOR_CHECKS
          ? `the ${MAX_ANCHOR_CHECKS} highest of its anchors in the ledger are not signed with the board's key, and no more are checked`
          : "none of its anchors in the ledger is signed with the board's key",
      );
    },
    head(last) {
      const head = o.receipts.head(key);
      if (last !== undefined) {
        const record = o.receipts.recordAt(last.seq);
        if (record === "missing") {
          throw new Error(`it no longer holds receipt ${last.seq}, which the ledger anchored`);
        }
        if (record !== "pruned" && record.hash !== last.hash) {
          throw new Error(`its receipt ${last.seq} is not the one the ledger anchored`);
        }
      }
      return head;
    },
    recordAt: (seq) => o.receipts.recordAt(seq),
    sign: (message) => ({ kid: key, sig: signWithBoardSeed(o.seed, message) }),
    verify,
  };
}
