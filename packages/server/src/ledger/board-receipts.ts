// A hosted board's receipts, read from the board's own database for its ledger chain. The board
// engine owns the file and may have it open, so it is opened read only.
//
// The hash of a receipt is computed here from its body, as the board does (caravanserai spec, section
// 8.2). The stored hash column is compared with it, never used in its place.
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { openDatabase } from "../db/open";
import { canonicalJson } from "../hash";
import { sha256Hex } from "../provenance/store";
import type { BoardReceipts } from "./chains";

interface ReceiptRow {
  seq: number;
  hash: string;
  body: string;
}

/** The receipt in a stored body, and its hash: over the canonical form of every member but `sig`. The
 *  board stores the canonical text itself, so any other text is no receipt. It is hashed as it
 *  stands, which matches no anchor, so the record reads as changed and not as missing. */
function readReceipt(body: string): { receipt?: Record<string, unknown>; hash: string } {
  try {
    const receipt = JSON.parse(body) as Record<string, unknown> | null;
    if (typeof receipt === "object" && receipt !== null && canonicalJson(receipt) === body) {
      const { sig: _sig, ...unsigned } = receipt;
      return { receipt, hash: `sha256:${sha256Hex(canonicalJson(unsigned))}` };
    }
  } catch {
    // Not JSON, or nested too deeply to walk.
  }
  return { hash: `sha256:${sha256Hex(body)}` };
}

/** Opens `{dir}/{board}.sqlite` read only. Undefined when the file does not exist. `recordAt` never
 *  answers `pruned`: a board keeps every receipt. */
export async function openBoardReceipts(
  path: string,
): Promise<(BoardReceipts & { close(): void }) | undefined> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the board directory joined with a board id; only whether the file exists.
  if (!existsSync(path)) return undefined;
  const board = basename(path, ".sqlite");
  const db = await openDatabase(path, undefined, { readonly: true });
  return {
    head() {
      const row = db
        .prepare("SELECT seq, hash, body FROM receipts ORDER BY seq DESC LIMIT 1")
        .get() as ReceiptRow | undefined;
      if (row === undefined) return undefined;
      const { receipt, hash } = readReceipt(row.body);
      if (receipt?.board !== board || receipt.seq !== row.seq) return undefined;
      return hash === row.hash ? { seq: row.seq, hash } : undefined;
    },
    recordAt(seq) {
      const row = db.prepare("SELECT body FROM receipts WHERE seq = ?").get(seq) as
        | Pick<ReceiptRow, "body">
        | undefined;
      return row === undefined ? "missing" : { hash: readReceipt(row.body).hash };
    },
    close: () => db.close?.(),
  };
}
