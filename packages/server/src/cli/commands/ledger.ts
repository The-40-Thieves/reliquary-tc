// `reliquary-tc ledger verify --vault <id> [path] [--json]`: check a vault's `.reliquary/ledger.jsonl`
// against its provenance chain in cache.db, the receipts of the boards hosted for it and the keys of
// both. Read-only. Exits 1 when any anchor fails: a chain rewritten, truncated or forked after it was
// anchored, or an anchor whose signature does not verify. Also when a hosted board cannot be read.
import { inspectLedger } from "../../ledger/inspect";
import { CliError } from "../cli-error";
import { type Cmd, resolveOrUsageExit } from "../shared";

export async function run_ledger(cmd: Cmd<"ledger">): Promise<void> {
  const cfg = resolveOrUsageExit(cmd.configPath);
  const r = await inspectLedger(cfg, cmd.vault);
  if (r.registry === "lost") {
    throw new CliError(
      `cannot verify signatures: ${r.registryDetail ?? "the auth registry is lost"}`,
    );
  }
  if (cmd.json) {
    process.stdout.write(`${JSON.stringify({ ok: r.ok, vault: r.vault, ...r.report }, null, 2)}\n`);
  } else {
    const { checked, pruned, unknown, issues } = r.report;
    process.stdout.write(
      `vault ${r.vault}: ${checked} anchor${checked === 1 ? "" : "s"} checked${pruned > 0 ? `, ${pruned} at pruned records` : ""}: ${r.ok ? "OK" : "FAILED"}\n`,
    );
    for (const [chain, n] of Object.entries(unknown)) {
      process.stdout.write(`  ${chain}: ${n} anchor${n === 1 ? "" : "s"} not checked here\n`);
    }
    for (const i of issues) {
      const at = [i.line === undefined ? "" : `line ${i.line}`, i.chain ?? ""].filter(Boolean);
      process.stdout.write(`  ${at.join(" ")}: ${i.problem}\n`);
    }
  }
  if (!r.ok) process.exitCode = 1;
}
