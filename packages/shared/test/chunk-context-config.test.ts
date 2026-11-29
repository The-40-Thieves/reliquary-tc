import { describe, expect, it } from "vitest";
import { EmbeddingsConfigSchema } from "../src/index";

describe("chunkContext configuration compatibility", () => {
  it("accepts frontmatter fields without changing existing boolean defaults", () => {
    expect(EmbeddingsConfigSchema.parse({}).chunkContext).toBe(true);
    expect(EmbeddingsConfigSchema.parse({ chunkContext: false }).chunkContext).toBe(false);
    expect(
      EmbeddingsConfigSchema.parse({ chunkContext: { frontmatterFields: ["summary"] } })
        .chunkContext,
    ).toEqual({ enabled: true, frontmatterFields: ["summary"] });
    expect(EmbeddingsConfigSchema.parse({ chunkContext: {} }).chunkContext).toEqual({
      enabled: true,
      frontmatterFields: [],
    });
  });
});
