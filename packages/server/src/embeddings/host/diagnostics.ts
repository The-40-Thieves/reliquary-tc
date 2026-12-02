import type { EmbedderHostKind } from "./types";

type HostSource = "config" | "default" | "kept-from-index" | "unknown";
const sources = new WeakMap<object, HostSource>();

interface HostConfig {
  provider: string;
  model: string;
  host?: EmbedderHostKind;
  memoryBudgetMb?: number;
}

export function markEmbedderHostSource(config: object, source: HostSource): void {
  sources.set(config, source);
}

export function applyKeptEmbedderHost(config: HostConfig): boolean {
  if (config.host !== "child-process" || config.provider === "local") return false;
  config.host = "in-process";
  markEmbedderHostSource(config, "kept-from-index");
  return true;
}

export function embedderHostView(config: HostConfig) {
  return {
    mode: config.provider === "local" ? (config.host ?? "in-process") : "not-applicable",
    source: sources.get(config) ?? "unknown",
    provider: config.provider,
    model: config.model,
    memoryBudgetMb: config.memoryBudgetMb,
  };
}

export type EmbedderHostView = ReturnType<typeof embedderHostView>;

export function formatEmbedderHostStartup(view: EmbedderHostView, pid = process.pid): string {
  // Only fixed tokens are printed bare; arbitrary provider/model values are JSON quoted.
  const provider = view.provider === "local" ? "local" : JSON.stringify(view.provider);
  return (
    `embedder host=${view.mode} source=${view.source} provider=${provider} model=${JSON.stringify(view.model)} ` +
    `memoryBudgetMb=${view.memoryBudgetMb ?? "none"} pid=${pid} child=none`
  );
}
