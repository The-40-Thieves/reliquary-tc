import { expect, it } from "vitest";
import { WriteInput } from "../src/tools/m1/notes/schemas";
import { planWriteNote } from "../src/tools/m1/notes/write-plan";
import { contentHash } from "../src/vault/paths";
import { captureExactNoteReplacement } from "../src/vault/persist-note";
import { makeTestVault } from "./m1-helpers";

it("plans the current governed replacement without recording a successful write", async () => {
  const before = "# Meeting agenda\n";
  const v = makeTestVault({ files: { "agenda.md": before } });
  try {
    const input = WriteInput.parse({
      vault: v.id,
      path: "agenda.md",
      content: "# Revised meeting agenda\n",
      mode: "overwrite",
      prev_hash: contentHash(before),
    });
    const plan = planWriteNote(
      {
        vaultRegistry: v.vaultRegistry,
        version: "test",
        startedAt: 0,
        embeddings: { provider: "none", model: "none" },
      },
      input,
      v.ctx(),
    );
    expect(plan.needsConfirm).toBe(true);
    expect(plan.mayRead).toBe(true);
    expect(plan.prevHash).toBe(contentHash(before));
    expect(plan.writePolicy).toEqual({
      requireCas: false,
      memoryDefense: { mode: "off", pii: false },
    });
    expect(
      captureExactNoteReplacement({
        vaultId: plan.v.id,
        root: plan.v.root,
        rel: plan.rel,
        content: plan.scan.content,
        expectedBefore: contentHash(before),
      }),
    ).toMatchObject({ before, after: input.content });
    expect(v.read("agenda.md")).toBe(before);
    const result = await v.call("write_note", input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("elicit_required");
    expect(v.read("agenda.md")).toBe(before);
  } finally {
    v.cleanup();
  }
});

it("keeps the existing confirmation burden for ordinary note work", async () => {
  const v = makeTestVault();
  try {
    const path = "agenda.md";
    const target = { vault: v.id, path };
    const results = [
      await v.call("write_note", { ...target, content: "Agenda\n" }),
      await v.call("read_note", target),
      await v.call("append_note", { ...target, content: "Next item\n" }),
      await v.call("read_note", target),
      await v.call("write_note", { ...target, content: "Revised agenda\n", mode: "overwrite" }),
    ];
    expect(results.map((result) => (result.ok ? "ok" : result.error.code))).toEqual([
      "ok",
      "ok",
      "ok",
      "ok",
      "elicit_required",
    ]);
    expect(v.read(path)).toBe("Agenda\nNext item\n");
  } finally {
    v.cleanup();
  }
});
