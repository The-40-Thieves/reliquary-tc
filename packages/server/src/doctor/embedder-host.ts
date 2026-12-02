import type { EmbedderHostView } from "../embeddings/host/diagnostics";
import type { Check } from "./types";

export function embedderHostCheck(view: EmbedderHostView): Check {
  return {
    id: "embeddings.host",
    category: "retrieval",
    run: () => ({
      status: "ok",
      summary: `embedder host: ${view.mode} (source: ${view.source}; resolved config, not running daemon)`,
      details: {
        mode: view.mode,
        source: view.source,
        provider: view.provider,
        model: view.model,
        memoryBudgetMb: String(view.memoryBudgetMb ?? "none"),
        observed: "configuration",
      },
    }),
  };
}
