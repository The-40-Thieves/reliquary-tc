import { describe, expect, it } from "vitest";
import { finalizeConfig } from "../src/config/load";
import { embedderHostCheck } from "../src/doctor/embedder-host";
import {
  applyKeptEmbedderHost,
  embedderHostView,
  formatEmbedderHostStartup,
} from "../src/embeddings/host/diagnostics";

describe("embedder host diagnostics", () => {
  const raw = { cacheDir: "/cache", vaults: [{ id: "main", path: "/vault" }] };

  it("distinguishes a schema default from the same explicit setting", () => {
    const implicit = finalizeConfig(structuredClone(raw), {}).embeddings;
    const explicit = finalizeConfig({ ...raw, embeddings: { host: "in-process" } }, {}).embeddings;
    expect(embedderHostView(implicit)).toMatchObject({ mode: "in-process", source: "default" });
    expect(embedderHostView(explicit)).toMatchObject({ mode: "in-process", source: "config" });
  });

  it("reports a configured child before a model has been loaded", () => {
    const config = finalizeConfig(
      {
        ...raw,
        embeddings: { host: "child-process", memoryBudgetMb: 1536 },
      },
      {},
    ).embeddings;
    const view = embedderHostView(config);
    expect(view).toMatchObject({ mode: "child-process", source: "config", memoryBudgetMb: 1536 });
    expect(formatEmbedderHostStartup(view, 42)).toContain(
      "host=child-process source=config provider=local",
    );
    expect(formatEmbedderHostStartup(view, 42)).toContain("memoryBudgetMb=1536 pid=42 child=none");
  });

  it("attributes a kept nonlocal provider to the sticky resolution", async () => {
    const config = finalizeConfig({ ...raw, embeddings: { host: "child-process" } }, {}).embeddings;
    config.provider = "ollama";
    expect(applyKeptEmbedderHost(config)).toBe(true);
    const view = embedderHostView(config);
    expect(view).toMatchObject({ mode: "not-applicable", source: "kept-from-index" });
    const result = await embedderHostCheck(view).run({ serverVersion: "test" });
    expect(result.details).toMatchObject({ source: "kept-from-index", observed: "configuration" });
    expect(result.summary).toContain("not running daemon");
  });
});
