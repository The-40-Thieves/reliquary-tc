// Anchoring chain heads in a vault's git repo (caravanserai design 0004, section 7). Each round, a
// chain whose head moved since its last anchor gets a signed line in `.reliquary/ledger.jsonl`, and
// the ledger is staged and committed through the companion plugin's git bridge. The bridge commits
// whatever is staged, so a round that finds any other file staged leaves the commit for a later
// round: an anchor never sweeps the user's own staged work into a server commit.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LedgerChain } from "./chains";
import { formatLine, LEDGER_PATH, ledgerMessage, parseLedger } from "./line";

/** The git operations anchoring needs, on paths relative to the vault root. */
export interface LedgerGit {
  /** The staged paths. Throws when the repo cannot be read. */
  staged(): Promise<string[]>;
  stage(path: string): Promise<void>;
  commit(message: string): Promise<void>;
}

export interface LedgerVault {
  id: string;
  root: string;
  /** The chains this vault anchors, read each round. */
  chains(): LedgerChain[];
  /** The vault's git bridge, or why anchoring cannot run there (no companion plugin, no git). */
  git(): LedgerGit | string;
}

export interface AnchorerOptions {
  vaults: readonly LedgerVault[];
  intervalMs: number;
  /** One line per distinct condition: a condition that persists is not repeated every round. */
  log: (message: string) => void;
  now?: () => Date;
  /** Only the leader anchors, so two server processes never append the same head twice. */
  isLeader?: () => boolean;
}

/** Refuse a symlink or other non-regular entry where the ledger or its folder belongs: the server
 *  writes only the vault's own `.reliquary/ledger.jsonl`, never a file a link points at. */
function checkEntry(path: string, kind: "file" | "dir"): boolean {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the vault root joined with the fixed LEDGER_PATH.
  if (!existsSync(path)) return false;
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- as above.
  const st = lstatSync(path);
  if (kind === "dir" ? !st.isDirectory() : !st.isFile()) {
    throw new Error(
      `${path} is not a plain ${kind === "dir" ? "folder" : "file"}; not writing the ledger`,
    );
  }
  return true;
}

export function readLedger(root: string): string {
  const file = join(root, LEDGER_PATH);
  if (!checkEntry(dirname(file), "dir") || !checkEntry(file, "file")) return "";
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- the vault root joined with the fixed LEDGER_PATH, checked above.
  return readFileSync(file, "utf8");
}

function appendLedger(root: string, text: string): void {
  const file = join(root, LEDGER_PATH);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- as above.
  if (!checkEntry(dirname(file), "dir")) mkdirSync(dirname(file), { recursive: true });
  checkEntry(file, "file");
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- as above.
  appendFileSync(file, text, "utf8");
}

const describe = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class Anchorer {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> = Promise.resolve();
  /** Anchors written to a vault's ledger and not yet committed, by vault. */
  private readonly uncommitted = new Map<string, string[]>();
  private readonly said = new Set<string>();
  private closed: Promise<void> | undefined;

  constructor(private readonly o: AnchorerOptions) {}

  start(): void {
    this.timer = setInterval(() => {
      this.anchor().catch(() => undefined);
    }, this.o.intervalMs);
    this.timer.unref?.();
  }

  /** One round over every vault. Rounds never overlap: a round waits for the one before it. */
  anchor(): Promise<void> {
    const round = this.running.then(() => this.round());
    this.running = round.catch(() => undefined);
    return round;
  }

  /** Stop the timer and anchor one last time. */
  close(): Promise<void> {
    this.closed ??= (async () => {
      clearInterval(this.timer);
      await this.anchor();
    })();
    return this.closed;
  }

  private once(key: string, message: string): void {
    if (this.said.has(key)) return;
    this.said.add(key);
    this.o.log(message);
  }

  private async round(): Promise<void> {
    if (this.o.isLeader !== undefined && !this.o.isLeader()) return;
    for (const v of this.o.vaults) {
      try {
        await this.anchorVault(v);
      } catch (e) {
        this.once(`${v.id}:error:${describe(e)}`, `[ledger] vault ${v.id}: ${describe(e)}`);
      }
    }
  }

  private async anchorVault(v: LedgerVault): Promise<void> {
    const git = v.git();
    if (typeof git === "string") {
      this.once(`${v.id}:off`, `[ledger] anchoring is off for vault ${v.id}: ${git}`);
      return;
    }
    const anchored = new Map<string, { seq: number; hash: string }>();
    for (const a of parseLedger(readLedger(v.root)).lines) {
      anchored.set(a.chain, { seq: a.head_seq, hash: a.head_hash });
    }
    const ts = (this.o.now?.() ?? new Date()).toISOString();
    let text = "";
    const written: string[] = [];
    for (const chain of v.chains()) {
      const head = chain.head();
      if (head === undefined) continue;
      const before = anchored.get(chain.chain);
      if (before?.seq === head.seq && before.hash === head.hash) continue;
      const fields = { ts, chain: chain.chain, head_seq: head.seq, head_hash: head.hash };
      const signed = chain.sign(ledgerMessage(fields));
      if (signed === undefined) {
        this.once(
          `${v.id}:unsigned:${chain.chain}`,
          `[ledger] vault ${v.id}: no signing key for ${chain.chain}, its head is not anchored`,
        );
        continue;
      }
      text += formatLine({ ...fields, ...signed });
      written.push(`${chain.chain}@${head.seq}`);
    }
    if (text !== "") appendLedger(v.root, text);
    const labels = [...(this.uncommitted.get(v.id) ?? []), ...written];
    if (labels.length === 0) return;
    this.uncommitted.set(v.id, labels);
    const others = (await git.staged()).filter((p) => p !== LEDGER_PATH);
    if (others.length > 0) {
      this.once(
        `${v.id}:staged`,
        `[ledger] vault ${v.id}: ${others.length} other staged file(s), so the anchor commit waits for an index that holds only the ledger`,
      );
      return;
    }
    await git.stage(LEDGER_PATH);
    await git.commit(`reliquary-tc: anchor ${labels.join(", ")}`);
    this.uncommitted.delete(v.id);
    // A condition that cleared may come back; say so again when it does.
    for (const key of [...this.said]) {
      if (key.startsWith(`${v.id}:`)) this.said.delete(key);
    }
  }
}
