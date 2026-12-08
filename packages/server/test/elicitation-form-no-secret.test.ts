// Guards the MCP elicitation surface: every form this server sends is built in one place
// (mcp/elicit-form.ts) and asks only for a boolean approval, and the one URL-mode sender is the
// managed review link prompt (mcp/review-link-prompt.ts). A new form field, a second builder, or
// a second URL-mode sender fails here rather than in review.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildConfirmElicitationParams } from "../src/mcp/elicit-form";

const SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));
// A URL-mode prompt is sent either as a literal `mode: "url"` (any quoting) or through the SDK's
// `elicitUrl(...)` helper, which adds the mode itself and leaves no literal in the source.
const URL_MODE = /["']?\bmode["']?\s*:\s*["'`]url["'`]|\belicitUrl\s*\(/;
const SECRET_WORDS = /pass(word|phrase)|secret|token|credential|api.?key/i;

interface SourceFile {
  rel: string;
  text: string;
}

function loadSourceFiles(dir: string = SRC_DIR): SourceFile[] {
  const out: SourceFile[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...loadSourceFiles(full));
    } else if (entry.name.endsWith(".ts")) {
      out.push({
        rel: relative(SRC_DIR, full).split(sep).join("/"),
        text: readFileSync(full, "utf8"),
      });
    }
  }
  return out;
}

function assertConfirmationOnly(params: ReturnType<typeof buildConfirmElicitationParams>): void {
  expect(params.mode).toBe("form");
  const properties = params.requestedSchema.properties;
  expect(Object.keys(properties)).toEqual(["approve"]);
  for (const [key, property] of Object.entries(properties)) {
    expect(key).not.toMatch(SECRET_WORDS);
    // Every string the field carries (title, and any description added later), not the title alone.
    expect(JSON.stringify(property)).not.toMatch(SECRET_WORDS);
    expect(property.type).toBe("boolean");
  }
}

const CONFIRM_INPUTS: Array<[string, string | undefined]> = [
  ["vault.delete_note", undefined],
  ["vault.move_note", "notes/Quarterly plan.md"],
  ["vault.write_note", "secrets/password-token.md"],
];

describe("elicitation forms", () => {
  it("only mcp/elicit-form.ts builds a requested schema", () => {
    const sources = loadSourceFiles();
    expect(sources.length).toBeGreaterThan(100);
    const builders = sources
      .filter((file) => file.text.includes("requestedSchema"))
      .map((file) => file.rel);
    expect(builders).toEqual(["mcp/elicit-form.ts"]);
  });

  it("only mcp/review-link-prompt.ts sends URL-mode elicitation", () => {
    const sources = loadSourceFiles();
    expect(sources.length).toBeGreaterThan(100);
    // A new sender must be added here on purpose: a URL prompt can carry a caller to any page.
    const urlSenders = sources.filter((file) => URL_MODE.test(file.text)).map((file) => file.rel);
    expect(urlSenders).toEqual(["mcp/review-link-prompt.ts"]);
  });

  it("the confirmation form asks only for a boolean approval", () => {
    for (const [name, path] of CONFIRM_INPUTS) {
      assertConfirmationOnly(buildConfirmElicitationParams(name, path));
    }
  });

  it("keeps the filename visible in a bounded long-target summary", () => {
    const folder = "projects/quarterly-planning/".repeat(12);
    const params = buildConfirmElicitationParams("write_note", `${folder}Minutes.md`, "work");
    expect(params.message).toContain("Minutes.md");
    expect(params.message).toContain("truncated");
    expect(params.message).toMatch(/SHA-256: [0-9a-f]{16}/);
    expect(params.message.length).toBeLessThan(500);
    assertConfirmationOnly(params);
  });
});
