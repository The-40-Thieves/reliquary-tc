// Anchoring chain heads in a vault's git repo (caravanserai design 0004, section 7). Each round, a
// chain whose head moved since its last anchor gets a signed line in `.reliquary/ledger.jsonl`, and
// the ledger is staged and committed through the companion plugin's git bridge. The bridge commits
// whatever is staged, so a round that finds any other file staged (in the vault or elsewhere in the
// repository it sits in), or finds the ledger staged by someone else, leaves the commit for a later
// round: an anchor never sweeps the user's own staged work into a server commit. The bridge cannot
// check and commit in one step, so a file staged in the moment between the two still goes in.
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { errorMessage } from "../util/errors";
import { notifyManagedWrite, requireManagedWriteOwnership } from "../vault/managed-write-ownership";
import type { ChainHead, LedgerChain, OpenedChains } from "./chains";
import { formatLine, LEDGER_PATH, type LedgerLine, ledgerMessage, parseLedger } from "./line";

export interface LedgerStatus {
  /** Staged paths inside the vault. */
  staged: string[];
  /** Paths inside the vault with changes not staged, untracked ones included. */
  changed: string[];
  /** How many staged paths lie outside the vault, in the repository it sits in. */
  stagedOutside: number;
}

/** The git operations anchoring needs, on paths relative to the vault root. */
export interface LedgerGit {
  /** Throws when the repo cannot be read. */
  status(): Promise<LedgerStatus>;
  stage(path: string): Promise<void>;
  commit(message: string): Promise<void>;
}

/** The commit label for ledger lines found uncommitted at startup, written by an earlier process. */
const EARLIER = "uncommitted ledger lines";

export interface LedgerVault {
  id: string;
  root: string;
  /** Opens the chains this vault anchors, each round. Nothing stays open between rounds, so on
   *  Windows too a board's file can be moved or deleted. */
  open(): Promise<OpenedChains>;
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
  requireManagedWriteOwnership();
  notifyManagedWrite([file]);
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- as above.
  if (!checkEntry(dirname(file), "dir")) mkdirSync(dirname(file), { recursive: true });
  checkEntry(file, "file");
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- as above.
  appendFileSync(file, text, "utf8");
}

/** The signed anchor of a chain whose head moved since `last`, its last anchor, or undefined when it
 *  did not move. Throws why the head cannot be anchored. */
function movedHead(
  chain: LedgerChain,
  last: ChainHead | undefined,
  ts: string,
): LedgerLine | undefined {
  const head = chain.head(last);
  if (head === undefined || (last?.seq === head.seq && last.hash === head.hash)) return undefined;
  const fields = { ts, chain: chain.chain, head_seq: head.seq, head_hash: head.hash };
  const signed = chain.sign(ledgerMessage(fields));
  if (signed === undefined) throw new Error("no signing key is available");
  return { ...fields, ...signed };
}

export class Anchorer {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running: Promise<void> = Promise.resolve();
  /** Anchors written to a vault's ledger and not yet committed, by vault. */
  private readonly uncommitted = new Map<string, string[]>();
  /** Vaults whose ledger this process staged and has not committed yet. */
  private readonly stagedHere = new Set<string>();
  /** Vaults checked once for ledger lines an earlier process left uncommitted. */
  private readonly recovered = new Set<string>();
  private readonly said = new Set<string>();
  /** The fault last logged for a chain, by vault and chain, until the chain can be anchored again. */
  private readonly faults = new Map<string, string>();
  private closed: Promise<void> | undefined;
  private abandoned = false;

  constructor(private readonly o: AnchorerOptions) {}

  start(): void {
    this.timer = setInterval(() => {
      this.anchor().catch(() => undefined);
    }, this.o.intervalMs);
    this.timer.unref();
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

  /** Give up on the rounds running and queued: from here on none signs, logs or asks for a stage or
   *  commit, however late the git bridge answers. A request already sent may still be carried out. */
  abandon(): void {
    this.abandoned = true;
  }

  private once(key: string, message: string): void {
    if (this.said.has(key)) return;
    this.said.add(key);
    this.o.log(message);
  }

  private fault(vault: string, chain: string, why: string): void {
    const key = `${vault}:${chain}`;
    if (this.faults.get(key) === why) return;
    this.faults.set(key, why);
    this.o.log(`[ledger] vault ${vault}: ${chain} is not anchored: ${why}`);
  }

  private async round(): Promise<void> {
    if (this.o.isLeader !== undefined && !this.o.isLeader()) return;
    for (const v of this.o.vaults) {
      if (this.abandoned) return;
      try {
        await this.anchorVault(v);
      } catch (e) {
        if (this.abandoned) return;
        this.once(`${v.id}:error:${errorMessage(e)}`, `[ledger] vault ${v.id}: ${errorMessage(e)}`);
      }
    }
  }

  /** Why the index holds more than this process's ledger change, or undefined when it does not. */
  private waitingOn(vault: string, s: LedgerStatus): { key: string; why: string } | undefined {
    if (s.stagedOutside > 0) {
      return {
        key: "outside",
        why: `${s.stagedOutside} staged file(s) outside the vault, in the repository it sits in`,
      };
    }
    const others = s.staged.filter((p) => p !== LEDGER_PATH).length;
    if (others > 0) return { key: "others", why: `${others} other staged file(s)` };
    if (s.staged.includes(LEDGER_PATH) && !this.stagedHere.has(vault)) {
      return { key: "ledger", why: "the ledger file is staged by someone else" };
    }
    return undefined;
  }

  /** Once per vault, before the first round writes: a ledger that is already changed holds lines
   *  an earlier process wrote and never committed, and the in-memory list of them died with it. */
  private async recover(v: LedgerVault, git: LedgerGit): Promise<void> {
    if (this.recovered.has(v.id)) return;
    const s = await git.status();
    const dirty =
      readLedger(v.root) !== "" &&
      (s.changed.includes(LEDGER_PATH) || s.staged.includes(LEDGER_PATH));
    if (dirty && !this.uncommitted.has(v.id)) this.uncommitted.set(v.id, [EARLIER]);
    this.recovered.add(v.id);
  }

  /** Appends a signed line for each chain whose head moved since its last anchor, and returns
   *  their labels. A chain that cannot be read or anchored never stops the others. */
  private async appendMovedHeads(v: LedgerVault): Promise<string[]> {
    const opened = await v.open();
    try {
      return this.abandoned ? [] : this.appendFrom(v, opened);
    } finally {
      opened.close();
    }
  }

  private appendFrom(v: LedgerVault, { chains, unreadable }: OpenedChains): string[] {
    for (const { chain, why } of unreadable) this.fault(v.id, chain, why);
    const anchored = new Map<string, ChainHead>();
    for (const a of parseLedger(readLedger(v.root)).lines) {
      anchored.set(a.chain, { seq: a.head_seq, hash: a.head_hash });
    }
    const ts = (this.o.now?.() ?? new Date()).toISOString();
    let text = "";
    const written: string[] = [];
    for (const chain of chains) {
      try {
        const line = movedHead(chain, anchored.get(chain.chain), ts);
        this.faults.delete(`${v.id}:${chain.chain}`);
        if (line === undefined) continue;
        text += formatLine(line);
        written.push(`${line.chain}@${line.head_seq}`);
      } catch (e) {
        this.fault(v.id, chain.chain, errorMessage(e));
      }
    }
    if (text !== "") appendLedger(v.root, text);
    return written;
  }

  private async anchorVault(v: LedgerVault): Promise<void> {
    const git = v.git();
    if (typeof git === "string") {
      this.once(`${v.id}:off`, `[ledger] anchoring is off for vault ${v.id}: ${git}`);
      return;
    }
    await this.recover(v, git);
    if (this.abandoned) return;
    const written = await this.appendMovedHeads(v);
    if (this.abandoned) return;
    const labels = [...(this.uncommitted.get(v.id) ?? []), ...written];
    if (labels.length === 0) return;
    this.uncommitted.set(v.id, labels);
    const status = await git.status();
    if (this.abandoned) return;
    const waiting = this.waitingOn(v.id, status);
    if (waiting !== undefined) {
      this.once(
        `${v.id}:staged:${waiting.key}`,
        `[ledger] vault ${v.id}: ${waiting.why}, so the anchor commit waits for an index that holds only the ledger`,
      );
      return;
    }
    this.stagedHere.add(v.id);
    await git.stage(LEDGER_PATH);
    if (this.abandoned) return;
    await git.commit(`reliquary-tc: anchor ${labels.join(", ")}`);
    this.stagedHere.delete(v.id);
    this.uncommitted.delete(v.id);
    // A condition that cleared may come back; say so again when it does.
    for (const key of [...this.said]) {
      if (key.startsWith(`${v.id}:`)) this.said.delete(key);
    }
  }
}
