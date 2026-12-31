// A hosted board's receipts, read from the board's own database for its ledger chain. The board
// engine owns the file and may have it open, so it is opened read only, and only while it is read.
//
// The hash of a receipt is computed here from its body, as the board does (caravanserai spec, section
// 8.2). The stored hash column is compared with it, never used in its place. The last receipt must
// also carry the board's signature (section 8.3).
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { boardKeyStore, verifyBoardSignature } from "../auth/board-keys";
import { authKeysDir } from "../auth/registry-markers";
import { boardsDir } from "../boards/paths";
import { openDatabase } from "../db/open";
import { canonicalJson } from "../hash";
import { sha256Hex } from "../provenance/store";
import { errorMessage } from "../util/errors";
import { type BoardReceipts, boardChain, type OpenedChains } from "./chains";

/** What a receipt's signature covers before the receipt's own canonical text. */
const RECEIPT_DOMAIN = "caravanserai/1 receipt\n";

interface HeadRow {
  seq_text: string;
  hash: string;
  body: string;
}

/** The receipt in a stored body, the text the board signed (the canonical form of every member but
 *  `sig`) and its hash. The board stores the canonical text itself, so any other text is no receipt.
 *  It is hashed as it stands, which matches no anchor, so the record reads as changed and not as
 *  missing. */
function readReceipt(body: string): {
  receipt?: Record<string, unknown>;
  text: string;
  hash: string;
} {
  const hashed = (text: string) => ({ text, hash: `sha256:${sha256Hex(text)}` });
  try {
    const receipt = JSON.parse(body) as Record<string, unknown> | null;
    if (
      typeof receipt === "object" &&
      receipt !== null &&
      !Array.isArray(receipt) &&
      canonicalJson(receipt) === body
    ) {
      const { sig: _sig, ...unsigned } = receipt;
      return { receipt, ...hashed(canonicalJson(unsigned)) };
    }
  } catch {
    // Not JSON, or nested too deeply to walk.
  }
  return hashed(body);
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
    head(key) {
      // As text: past the safe integers, node:sqlite throws on a number and the others round it.
      const row = db
        .prepare(
          "SELECT CAST(seq AS TEXT) AS seq_text, hash, body FROM receipts ORDER BY seq DESC LIMIT 1",
        )
        .get() as HeadRow | undefined;
      if (row === undefined) return undefined;
      const { receipt, text, hash } = readReceipt(row.body);
      const seq = receipt?.seq;
      // The ledger reads back only a positive safe integer, so no other seq may be anchored.
      const own = typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0;
      if (!own || String(seq) !== row.seq_text || receipt?.board !== board || hash !== row.hash) {
        throw new Error("its last receipt is not the one the board recorded");
      }
      const { key: by, sig } = receipt;
      const signed =
        by === key &&
        typeof sig === "string" &&
        verifyBoardSignature(key, `${RECEIPT_DOMAIN}${text}`, sig);
      if (!signed) throw new Error("its last receipt is not signed with the board's key");
      return { seq, hash };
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

/** The receipt chains of the boards `config` hosts for `vaultId`. A board whose key or file cannot
 *  be read is in `unreadable` and never fails the others. Until `close`, the files stay open. */
export async function openBoardChains(
  config: Pick<ServerConfig, "cacheDir" | "boards">,
  vaultId: string,
): Promise<OpenedChains> {
  const keys = boardKeyStore(authKeysDir(config.cacheDir));
  const chains: OpenedChains["chains"] = [];
  const unreadable: OpenedChains["unreadable"] = [];
  const files: { close(): void }[] = [];
  for (const { id: board, vault } of config.boards?.hosted ?? []) {
    if (vault !== vaultId) continue;
    try {
      const seed = keys.load(board);
      if (seed === undefined) throw new Error("this server holds no signing key for the board");
      const path = join(boardsDir(config), `${board}.sqlite`);
      const receipts = await openBoardReceipts(path);
      if (receipts === undefined) throw new Error(`its database ${path} does not exist`);
      files.push(receipts);
      chains.push(boardChain({ board, seed, receipts }));
    } catch (e) {
      unreadable.push({ chain: `board:${board}`, why: errorMessage(e) });
    }
  }
  return {
    chains,
    unreadable,
    close() {
      for (const file of files) {
        try {
          file.close();
        } catch {
          // Read only: there is nothing to lose, and the lines read from it still count.
        }
      }
    },
  };
}
