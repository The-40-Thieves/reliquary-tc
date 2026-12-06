// bulk_set_property's input. A call names its notes one of two ways: `paths` with one shared
// `value`, or `items` carrying a value per note, so a backfill whose value depends on the note is
// still one call and one confirmation.
import { ElicitToken, VaultId, VaultPath } from "@the-40-thieves/reliquary-tc-shared";
import { z } from "zod";
import type { ConfirmationScope } from "../../mcp/confirm-scope";
import { ResponseFormatInput } from "../../util/response-format";
import { normalizeVaultPath } from "../../vault/paths";

export const BulkConcurrency = z.number().int().min(1).max(16).default(4);

const MAX_NOTES = 500;

const SetPropertyItem = z.object({ path: VaultPath, value: z.unknown() }).strict();

const BulkSetPropertyShape = z
  .object({
    vault: VaultId,
    idempotency_key: z.string().min(1).max(128).optional(),
    paths: z.array(VaultPath).min(1).max(MAX_NOTES).optional(),
    key: z.string().min(1),
    value: z.unknown().optional(),
    items: z.array(SetPropertyItem).min(1).max(MAX_NOTES).optional(),
    max_concurrent: BulkConcurrency,
    stop_on_first_error: z.boolean().default(false),
    elicit_token: ElicitToken.optional(),
    ...ResponseFormatInput,
  })
  .strict();

type BulkSetPropertyArgs = z.infer<typeof BulkSetPropertyShape>;

function refuse(ctx: z.RefinementCtx, path: PropertyKey[], message: string): void {
  ctx.addIssue({ code: "custom", path, message });
}

/** The note a path names, so `a.md` and `./a.md` count as one. A path that does not normalize is
 *  left as written: the handler refuses that item on its own. */
function noteKey(path: string): string {
  try {
    return normalizeVaultPath(path);
  } catch {
    return path;
  }
}

function refineItems(items: { path: string }[], data: object, ctx: z.RefinementCtx): void {
  if ("paths" in data) refuse(ctx, ["paths"], "give either `paths` or `items`, not both");
  if ("value" in data) refuse(ctx, ["value"], "with `items`, each item carries its own `value`");
  const seen = new Set<string>();
  items.forEach((item, i) => {
    if (!("value" in item)) refuse(ctx, ["items", i, "value"], "each item needs a `value`");
    const key = noteKey(item.path);
    if (seen.has(key)) refuse(ctx, ["items", i, "path"], "this note appears twice");
    seen.add(key);
  });
}

function refineBulkSetProperty(data: BulkSetPropertyArgs, ctx: z.RefinementCtx): void {
  if (data.items !== undefined) refineItems(data.items, data, ctx);
  else if (data.paths === undefined)
    refuse(ctx, ["paths"], "give `paths` with a `value`, or `items`");
  else if (!("value" in data)) refuse(ctx, ["value"], "`paths` needs a `value` (null is allowed)");
}

export const BulkSetPropertyInput = BulkSetPropertyShape.superRefine(refineBulkSetProperty);

/** The notes a call names with the value each one gets, in the caller's order. */
export function setPropertyTargets(input: BulkSetPropertyArgs): { path: string; value: unknown }[] {
  if (input.items !== undefined)
    return input.items.map((item) => ({ path: item.path, value: item.value ?? null }));
  return (input.paths ?? []).map((path) => ({ path, value: input.value ?? null }));
}

/** What one confirmation of a call covers: its notes and how many different values they get. */
export function setPropertyScope(input: BulkSetPropertyArgs): ConfirmationScope {
  const targets = setPropertyTargets(input);
  const values = new Set(targets.map((t) => JSON.stringify(t.value)));
  return { notes: targets.length, distinct_values: values.size };
}
