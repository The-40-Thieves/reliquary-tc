// One anchor in a vault's ledger (caravanserai design 0004, section 7): a chain's head at a moment,
// signed by the key that chain is signed with. `.reliquary/ledger.jsonl` holds one per line and only
// ever grows, so git history shows every head the server vouched for.
import { foldPath } from "../acl";
import { canonicalJson } from "../hash";
import { sha256Hex } from "../provenance/store";

/** The ledger's path in the vault, relative to the vault root. */
export const LEDGER_PATH = ".reliquary/ledger.jsonl";

const LEDGER_PLACE = /(?:^|\/)\.reliquary(?:$|\/ledger\.jsonl(?:$|\/))/;

/**
 * Whether `path` is a ledger, or would take a ledger's place: an entry with the name of its folder, or
 * one below its own name. The server writes no ledger where something else is. In any letter case, and
 * at any depth, as another configured vault may lie inside this one.
 */
export const isLedgerPlace = (path: string): boolean => LEDGER_PLACE.test(foldPath(path, true));

const LEDGER_DOMAIN = "reliquary-tc:ledger:v1:";

export interface LedgerLine {
  /** When the head was anchored, as an ISO 8601 timestamp. */
  ts: string;
  /** `provenance:<vault>` or `board:<id>`. */
  chain: string;
  head_seq: number;
  head_hash: string;
  /** The signing key: a registry kid for provenance, the board's `ed25519:` key id for a board. */
  kid: string;
  sig: string;
}

/** The exact bytes an anchor's signature covers: the domain tag and the hash of its fields. */
export const ledgerMessage = (l: Omit<LedgerLine, "kid" | "sig">): string =>
  `${LEDGER_DOMAIN}${sha256Hex(
    canonicalJson({ ts: l.ts, chain: l.chain, head_seq: l.head_seq, head_hash: l.head_hash }),
  )}`;

/** One ledger line, newline included, with its fields in a fixed order. */
export const formatLine = (l: LedgerLine): string =>
  `${JSON.stringify({
    ts: l.ts,
    chain: l.chain,
    head_seq: l.head_seq,
    head_hash: l.head_hash,
    kid: l.kid,
    sig: l.sig,
  })}\n`;

const isLine = (v: unknown): v is LedgerLine => {
  if (typeof v !== "object" || v === null) return false;
  const l = v as Record<string, unknown>;
  return (
    typeof l.ts === "string" &&
    typeof l.chain === "string" &&
    typeof l.head_seq === "number" &&
    Number.isSafeInteger(l.head_seq) &&
    l.head_seq > 0 &&
    typeof l.head_hash === "string" &&
    typeof l.kid === "string" &&
    typeof l.sig === "string"
  );
};

export interface ParsedLedger {
  /** Each anchor with its 1-based line number. */
  lines: Array<LedgerLine & { line: number }>;
  /** Line numbers that are not an anchor. */
  bad: number[];
}

/** Every anchor in a ledger file's text. Blank lines are skipped; anything else unreadable is `bad`. */
export function parseLedger(text: string): ParsedLedger {
  const out: ParsedLedger = { lines: [], bad: [] };
  text.split("\n").forEach((raw, i) => {
    if (raw.trim() === "") return;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      out.bad.push(i + 1);
      return;
    }
    if (isLine(value)) out.lines.push({ ...value, line: i + 1 });
    else out.bad.push(i + 1);
  });
  return out;
}
