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

interface HeadRow {
  seq_text: string;
  hash: string;
  body: string;
}

/** The receipt in a stored body, and its hash: over the canonical form of every member but `sig`. The
 *  board stores the canonical text itself, so any other text is no receipt. It is hashed as it
 *  stands, which matches no anchor, so the record reads as changed and not as missing. */
function readReceipt(body: string): { receipt?: Record<string, unknown>; hash: string } {
  try {
    const receipt = JSON.parse(body) as Record<string, unknown> | null;
    if (
      typeof receipt === "object" &&
      receipt !== null &&
      !Array.isArray(receipt) &&
      canonicalJson(receipt) === body
    ) {
      const { sig: _sig, ...unsigned } = receipt;
      return { receipt, hash: `sha256:${sha256Hex(canonicalJson(unsigned))}` };
    }
  } catch {
    // Not JSON, or nested too deeply to walk.
  }
  return { hash: `sha256:${sha256Hex(body)}` };
}

/** Opens `{dir}/{board}.sqlite` read only. Undefined when the file does not exist; throws when it
 *  cannot be opened read only. `recordAt` never answers `pruned`: a board keeps every receipt. */
export async function openBoardReceipts(
  path: string,
): Promise<(BoardReceipts & { close(): void }) | undefined> {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the board directory joined with a board id; only whether the file exists.
  if (!existsSync(path)) return undefined;
  const board = basename(path, ".sqlite");
  const db = await openDatabase(path, undefined, { readonly: true, noWritableFallback: true });
  return {
    head() {
      // As text: past the safe integers, node:sqlite throws on a number and the others round it.
      const row = db
        .prepare(
          "SELECT CAST(seq AS TEXT) AS seq_text, hash, body FROM receipts ORDER BY seq DESC LIMIT 1",
        )
        .get() as HeadRow | undefined;
      if (row === undefined) return undefined;
      const { receipt, hash } = readReceipt(row.body);
      if (receipt?.board !== board || hash !== row.hash) return undefined;
      const { seq } = receipt;
      // The ledger reads back only a positive safe integer, so no other seq may be anchored.
      if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) return undefined;
      return String(seq) === row.seq_text ? { seq, hash } : undefined;
    },
    recordAt(seq) {
      const row = db.prepare("SELECT body FROM receipts WHERE seq = ?").get(seq) as
        | Pick<HeadRow, "body">
        | undefined;
      return row === undefined ? "missing" : { hash: readReceipt(row.body).hash };
    },
    close: () => db.close?.(),
  };
}
