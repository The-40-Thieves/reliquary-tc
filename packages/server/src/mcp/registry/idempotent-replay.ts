import type { ReliquaryTcError, ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { type DispatchObservability, telemetryDetail } from "./dispatch-observability";
import { memoizeSerialized } from "./result-governance";
import type { CallerContext } from "./types";

/** A successful cached response, accounted for without invoking the handler. */
export function idempotentSuccessReplay(
  observability: DispatchObservability,
  ctx: CallerContext,
  name: string,
  audit: (status: "ok", durationMs: number, resultSize: number) => void,
  claim: { data: unknown; json: string; resultSize: number },
  duration: number,
): ToolResult {
  const { data, json, resultSize } = claim;
  memoizeSerialized(data, json);
  audit("ok", duration, resultSize);
  observability.meter((m) =>
    m.observeToolCall(ctx.vaultId, name, "ok", duration / 1000, resultSize, telemetryDetail(ctx)),
  );
  observability.meter((m) => m.incIdempotencyHit(ctx.vaultId, name));
  return {
    ok: true,
    data,
    meta: { duration_ms: duration, result_size: resultSize, idempotent_replay: true },
  };
}

/** The terminal-error answer to a keyed call that hit an existing idempotency row (an
 *  `indeterminate_outcome` or a replayed overflow): audit it, count the hit and the failed call,
 *  and return the error result. The handler did not run this time either (THE-741), hence
 *  `idempotent_replay`. `extraMeta` carries the overflow figures. */
export function idempotentErrorReplay(
  observability: DispatchObservability,
  ctx: CallerContext,
  name: string,
  audit: (status: "error", durationMs: number, resultSize: number, code: string) => void,
  e: ReliquaryTcError,
  duration: number,
  resultSize: number,
  extraMeta: Record<string, number> = {},
): ToolResult {
  audit("error", duration, resultSize, e.code);
  observability.meter((m) => {
    m.incIdempotencyHit(ctx.vaultId, name);
    m.observeToolCall(
      ctx.vaultId,
      name,
      "error",
      duration / 1000,
      resultSize,
      telemetryDetail(ctx, e.code),
    );
  });
  return {
    ok: false,
    error: e.toJSON(),
    meta: { duration_ms: duration, result_size: resultSize, ...extraMeta, idempotent_replay: true },
  };
}
