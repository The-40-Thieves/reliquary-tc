// Checking a ledger against its chains (design 0004, section 7). Every anchor must be signed by its
// chain's key and must still match the chain: the record at its seq has its hash. A chain rewritten
// or truncated after an anchor, or one that forked from an earlier anchor, fails here, and git
// history shows when the ledger said otherwise.
import { errorMessage } from "../util/errors";
import type { ChainRecord, LedgerChain } from "./chains";
import { ledgerMessage, type ParsedLedger } from "./line";

export interface LedgerIssue {
  /** Absent when the issue is with the chain itself, not with one of its anchors. */
  line?: number;
  chain?: string;
  problem: string;
}

export interface LedgerReport {
  /** Anchors checked against a known chain. */
  checked: number;
  /** Anchors at a seq retention has pruned: signed, but no longer checkable against the chain. */
  pruned: number;
  /** Chains named in the ledger that the caller gave no chain for, with their anchor count. */
  unknown: Record<string, number>;
  issues: LedgerIssue[];
}

export function verifyLedger(
  ledger: ParsedLedger,
  chains: ReadonlyMap<string, LedgerChain>,
): LedgerReport {
  const report: LedgerReport = { checked: 0, pruned: 0, unknown: {}, issues: [] };
  for (const line of ledger.bad) report.issues.push({ line, problem: "not a ledger anchor" });
  const last = new Map<string, { seq: number; hash: string; line: number }>();
  for (const a of ledger.lines) {
    const chain = chains.get(a.chain);
    if (chain === undefined) {
      report.unknown[a.chain] = (report.unknown[a.chain] ?? 0) + 1;
      continue;
    }
    report.checked++;
    const issue = (problem: string) =>
      report.issues.push({ line: a.line, chain: a.chain, problem });
    if (!chain.verify(a.kid, ledgerMessage(a), a.sig)) {
      issue(`the signature does not verify under ${a.kid}`);
    }
    const before = last.get(a.chain);
    if (before !== undefined && a.head_seq < before.seq) {
      issue(`the head went back from seq ${before.seq} (line ${before.line}) to seq ${a.head_seq}`);
    } else if (before !== undefined && a.head_seq === before.seq && a.head_hash !== before.hash) {
      issue(`seq ${a.head_seq} has a different hash than at line ${before.line}: the chain forked`);
    }
    last.set(a.chain, { seq: a.head_seq, hash: a.head_hash, line: a.line });
    let record: ChainRecord;
    try {
      record = chain.recordAt(a.head_seq);
    } catch (e) {
      issue(`the chain's record at seq ${a.head_seq} cannot be read: ${errorMessage(e)}`);
      continue;
    }
    if (record === "pruned") {
      report.pruned++;
    } else if (record === "missing") {
      issue(`the chain no longer reaches seq ${a.head_seq}: it was truncated after this anchor`);
    } else if (record.hash !== a.head_hash) {
      issue(
        `the chain's record at seq ${a.head_seq} is not the anchored one: history was rewritten`,
      );
    }
  }
  return report;
}
