// Anchoring chain heads in git (caravanserai design 0004, section 7). Leaf schema: imports nothing
// from config.schema.ts or server.schema.ts. The vault ids it names are checked against the rest of
// the config in server.schema.ts's superRefine.
import { z } from "zod";

export const LedgerConfigSchema = z
  .object({
    vaults: z
      .array(z.string().min(1))
      .min(1)
      .describe(
        "Vaults that anchor their chain heads in `.reliquary/ledger.jsonl`, committed through the companion plugin's git bridge. Anchoring makes commits in the vault's repo, so it is off for every vault not listed here.",
      ),
    intervalMinutes: z
      .number()
      .int()
      .min(1)
      .max(1440)
      .default(15)
      .describe(
        "Minutes between anchors. A chain whose head has not moved since its last anchor is not anchored again. The server also anchors once on shutdown.",
      ),
  })
  .strict();
type LedgerConfig = z.infer<typeof LedgerConfigSchema>;

/** The parts of the server config a `ledger` section is checked against. */
interface LedgerContext {
  ledger?: LedgerConfig;
  vaults: readonly { id: string }[];
}

/** Each vault `ledger.vaults` names is a configured vault, listed once. */
export function refineLedger(cfg: LedgerContext, ctx: z.RefinementCtx): void {
  if (cfg.ledger === undefined) return;
  const vaults = new Set(cfg.vaults.map((v) => v.id));
  const seen = new Set<string>();
  cfg.ledger.vaults.forEach((id, i) => {
    if (!vaults.has(id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ledger", "vaults", i],
        message: `ledger.vaults[${i}] "${id}" is not a configured vault id.`,
      });
    }
    if (seen.has(id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["ledger", "vaults", i],
        message: `ledger.vaults[${i}] "${id}" is listed twice.`,
      });
    }
    seen.add(id);
  });
}
