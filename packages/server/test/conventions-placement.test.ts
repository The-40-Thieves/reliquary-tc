import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkNote } from "../src/conventions/check";
import { resolveConventions } from "../src/conventions/resolve";
import { CHECKED, confirmedCall, withVault } from "./conventions-helpers";

const schema = (body: string) => `---\nconventions:\n${body}\n---\n`;
const rule = schema("  placement:\n    types: { meeting: Meetings/ }\n    severity: block");
const body = "---\ntype: meeting\n---\nNotes\n";

describe("type placement conventions", () => {
  it("rejects new notes outside the declared folder and accepts descendants", async () => {
    await withVault({ ...CHECKED, files: { "SCHEMA.md": rule } }, async (v) => {
      const write = (path: string) =>
        v.call("write_note", { vault: "test", path, content: body, mode: "upsert" });
      const rejected = await write("Elsewhere/note.md");
      expect(rejected.ok ? "ok" : rejected.error.code).toBe("convention_blocked");
      expect(existsSync(join(v.root, "Elsewhere/note.md"))).toBe(false);
      expect((await write("Meetings/archive/note.md")).ok).toBe(true);
      expect((await write("Meetings2/note.md")).ok).toBe(false);
    });
  });

  it("returns the nearest type folder with provenance and allows explicit removal", async () => {
    await withVault(
      {
        files: {
          "SCHEMA.md": rule,
          "Alternative/SCHEMA.md": schema("  placement:\n    types: { meeting: Alternative/ }"),
          "Free/SCHEMA.md": schema("  placement:\n    types: { meeting: null }"),
        },
      },
      async (v) => {
        const r = await v.call("get_conventions", { vault: "test", path: "Alternative/a.md" });
        expect(r.ok && r.data).toMatchObject({
          effective: {
            placement: {
              types: { meeting: { values: ["Alternative"], source: "Alternative/SCHEMA.md" } },
            },
          },
        });
        const scope = { root: v.root, vaultId: v.id, acl: undefined, grantedScopes: ["*"] };
        const eff = resolveConventions(scope, "Free/a.md");
        expect(checkNote(eff, "Free/a.md", { type: "meeting" })).toEqual([]);
      },
    );
  });

  it("warns by default without blocking", async () => {
    await withVault(
      {
        ...CHECKED,
        files: { "SCHEMA.md": schema("  placement:\n    types: { meeting: Meetings/ }") },
      },
      async (v) => {
        const r = await v.call("write_note", {
          vault: "test",
          path: "Elsewhere/note.md",
          content: body,
          mode: "upsert",
        });
        expect(r.ok && r.data).toMatchObject({
          conventions: {
            warnings: [{ code: "placement_not_allowed", level: "warn", source: "SCHEMA.md" }],
          },
        });
      },
    );
  });

  it("reports an effective placement list that exceeds the response budget", async () => {
    await withVault(
      {
        maxResponseBytes: 100,
        files: {
          "SCHEMA.md": schema(
            "  placement:\n    types: { meeting: [Meetings/2026/January, Meetings/2026/February, Meetings/2026/March] }",
          ),
        },
      },
      async (v) => {
        const r = await v.call("get_conventions", { vault: "test" });
        expect(r.ok ? "ok" : r.error.code).toBe("overflow");
        expect(r.ok ? "" : r.error.message).toBe(
          "effective convention lists exceed response budget",
        );
      },
    );
  });

  it("judges a move and copy against the destination folder, preserving preexisting violations", async () => {
    await withVault(
      {
        ...CHECKED,
        files: {
          "SCHEMA.md": rule,
          "Meetings/a.md": body,
          "Elsewhere/b.md": body,
        },
      },
      async (v) => {
        for (const tool of ["copy_note", "move_note"]) {
          const r = await confirmedCall(v, tool, {
            vault: "test",
            from: "Meetings/a.md",
            to: "Elsewhere/c.md",
          });
          expect(r.ok ? "ok" : r.error.code).toBe("convention_blocked");
          expect(existsSync(join(v.root, "Elsewhere/c.md"))).toBe(false);
          expect(v.read("Meetings/a.md")).toBe(body);
        }
        const rename = await confirmedCall(v, "move_note", {
          vault: "test",
          from: "Elsewhere/b.md",
          to: "Elsewhere/renamed.md",
        });
        expect(rename.ok).toBe(true);
      },
    );
  });
});
