// index_vault reports how many online-only cloud placeholders it skipped, in both response formats,
// and the advertised output schema accepts the field. Forcing the download is operator config
// (indexing.cloudPlaceholders), threaded as a dependency: the tool takes no argument for it.
import { join } from "node:path";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { describe, expect, it } from "vitest";
import { toJson } from "../src/mcp/facade";
import { makeM2Vault } from "./m2-helpers";

const FILES = { "a.md": "# A\n\nzebra alpha\n", "sub/b.md": "# B\n\nzebra beta\n" };
// Matched by its vault-relative tail: the tool resolves the vault root itself, and on a Windows
// runner that is the long form of a temp path the test only knows in its short (8.3) form.
const flagB = (abs: readonly string[]) => abs.map((p) => p.endsWith(join("sub", "b.md")));

describe("index_vault and cloud placeholders", () => {
  for (const response_format of ["concise", "detailed"] as const) {
    it(`reports notes_placeholder_skipped and passes its own output schema (${response_format})`, async () => {
      const v = makeM2Vault({ files: FILES, detectPlaceholders: flagB });
      try {
        const r = await v.call("index_vault", { vault: v.id, response_format });
        expect(r.ok, JSON.stringify(r)).toBe(true);
        const data = (r as { data: Record<string, unknown> }).data;
        expect(data.notes_placeholder_skipped).toBe(1);
        expect(data.notes_indexed).toBe(1);
        const def = v.registry.list().find((t) => t.name === "index_vault");
        if (!def?.outputSchema) throw new Error("index_vault advertises no outputSchema");
        const validate = new AjvJsonSchemaValidator().getValidator(
          toJson(def.outputSchema) as never,
        );
        const result = validate(JSON.parse(JSON.stringify(data)));
        expect(result.valid, JSON.stringify(result)).toBe(true);
      } finally {
        v.cleanup();
      }
    });
  }

  it("the operator setting downloads instead: nothing skipped, both notes indexed", async () => {
    const v = makeM2Vault({
      files: FILES,
      cloudPlaceholders: "download",
      detectPlaceholders: flagB,
    });
    try {
      const r = await v.call("index_vault", { vault: v.id });
      const data = (r as { data: Record<string, unknown> }).data;
      expect(data.notes_placeholder_skipped).toBe(0);
      expect(data.notes_indexed).toBe(2);
    } finally {
      v.cleanup();
    }
  });

  it("the tool's input has no argument that forces a download", async () => {
    const v = makeM2Vault({ files: FILES });
    try {
      const r = await v.call("index_vault", { vault: v.id, cloudPlaceholders: "download" });
      expect(r.ok).toBe(false);
    } finally {
      v.cleanup();
    }
  });
});

describe("indexing.cloudPlaceholders", () => {
  const base = { vaults: [{ id: "v", path: "/tmp/v" }] };

  it('defaults to "skip" and accepts "download"', () => {
    expect(ServerConfigSchema.parse(base).indexing.cloudPlaceholders).toBe("skip");
    expect(
      ServerConfigSchema.parse({ ...base, indexing: { cloudPlaceholders: "download" } }).indexing
        .cloudPlaceholders,
    ).toBe("download");
  });

  it("rejects any other value", () => {
    expect(() =>
      ServerConfigSchema.parse({ ...base, indexing: { cloudPlaceholders: "hydrate" } }),
    ).toThrow();
  });
});
