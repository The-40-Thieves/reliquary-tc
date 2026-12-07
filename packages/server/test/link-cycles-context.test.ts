// find_link_cycles `include_context` (Refs #1332): the line each link of a returned loop is written
// on, so a caller can tell a loop of "see X" pointers from one whose notes hold the fact.
import { afterEach, describe, expect, it } from "vitest";
import {
  LINK_CONTEXT_BYTE_BUDGET,
  LINK_CONTEXT_TEXT_CAP,
} from "../src/tools/m1/link-cycle-context";
import { type CycleResult, contextOf, scanCycles } from "./link-cycles-test-helpers";
import type { TestVault } from "./m1-helpers";

let v: TestVault;
afterEach(() => v?.cleanup());

async function scan(
  files: Record<string, string>,
  input: Record<string, unknown> = {},
  opts: Parameters<typeof scanCycles>[2] = {},
): Promise<CycleResult> {
  const run = await scanCycles(files, { include_context: true, ...input }, opts);
  v = run.v;
  return run.d;
}

/** A loop of three notes named `<stem> A/B/C`, each with the given text around its one link. */
const ring = (stem: string, a: string, b: string, c: string): Record<string, string> => ({
  [`${stem} A.md`]: a,
  [`${stem} B.md`]: b,
  [`${stem} C.md`]: c,
});

const POINTERS = ring(
  "See",
  "# A\n\nIntro line.\nFor the retention rule see [[See B]].\n",
  "---\ntitle: B\n---\nDefined in [[See C]], not here.\n",
  "   - The rule is described in [[See A]].  \n",
);

describe("find_link_cycles: include_context", () => {
  it("returns the line and text of every link of a loop, the closing link included", async () => {
    const d = await scan(POINTERS);
    expect(d.cycles).toEqual([["See A.md", "See B.md", "See C.md", "See A.md"]]);
    expect(d.link_context).toEqual([
      [
        {
          from: "See A.md",
          to: "See B.md",
          line: 4,
          text: "For the retention rule see [[See B]].",
        },
        { from: "See B.md", to: "See C.md", line: 4, text: "Defined in [[See C]], not here." },
        {
          from: "See C.md",
          to: "See A.md",
          line: 1,
          text: "- The rule is described in [[See A]].",
        },
      ],
    ]);
    expect(d).not.toHaveProperty("context_truncated");
  });

  it("names the property of a link written in frontmatter and leaves it off a body link", async () => {
    const d = await scan(
      ring("Prop", '---\nrelated:\n  - "[[Prop B]]"\n---\nbody\n', "[[Prop C]]\n", "[[Prop A]]\n"),
    );
    expect(contextOf(d, "Prop A.md")).toEqual({
      from: "Prop A.md",
      to: "Prop B.md",
      line: 3,
      text: '- "[[Prop B]]"',
      property: "related",
    });
    expect(contextOf(d, "Prop B.md")).toEqual({
      from: "Prop B.md",
      to: "Prop C.md",
      line: 1,
      text: "[[Prop C]]",
    });
  });

  it("reports the property line, not a YAML comment holding the same link", async () => {
    const d = await scan(
      ring(
        "Note",
        '---\n# See [[Note B]] for an example\nrelated: "[[Note B]]"\n---\n',
        "[[Note C]]\n",
        "[[Note A]]\n",
      ),
    );
    expect(contextOf(d, "Note A.md")).toEqual({
      from: "Note A.md",
      to: "Note B.md",
      line: 3,
      text: 'related: "[[Note B]]"',
      property: "related",
    });
  });
});

describe("find_link_cycles: include_context, which link is reported", () => {
  it("returns the first of several links to the same note and counts the rest in more", async () => {
    const d = await scan(
      ring(
        "Twice",
        "first [[Twice B]]\n\nagain [[Twice B|b]] and [[Twice B#Head]]\n",
        "[[Twice C]]\n",
        "[[Twice A]]\n",
      ),
    );
    expect(contextOf(d, "Twice A.md")).toMatchObject({
      line: 1,
      text: "first [[Twice B]]",
      more: 2,
    });
    expect(contextOf(d, "Twice B.md")).not.toHaveProperty("more");
  });

  it("skips a link in a code block or code span when picking the line", async () => {
    const d = await scan(
      ring(
        "Code",
        "```\n[[Code B]]\n```\nan example: `[[Code B]]`\nreal [[Code B]]\n",
        "[[Code C]]\n",
        "[[Code A]]\n",
      ),
    );
    const link = contextOf(d, "Code A.md");
    expect(link).toMatchObject({ line: 5, text: "real [[Code B]]" });
    expect(link).not.toHaveProperty("more");
  });
});

describe("find_link_cycles: include_context, bounds", () => {
  it("gives context only to the loops on the returned page", async () => {
    const files = { ...POINTERS, ...ring("Zed", "[[Zed B]]\n", "[[Zed C]]\n", "[[Zed A]]\n") };
    const d = await scan(files, { limit: 1 });
    expect(d.total).toBe(2);
    expect(d.cycles).toHaveLength(1);
    expect(d.link_context).toHaveLength(1);
    expect(JSON.stringify(d.link_context)).not.toContain("Zed");
  });

  it("caps a long line in code points and flags it", async () => {
    const d = await scan(
      ring("Long", `[[Long B]] ${"\u{1F600}".repeat(400)}\n`, "[[Long C]]\n", "[[Long A]]\n"),
    );
    const link = contextOf(d, "Long A.md");
    expect([...(link?.text ?? "")]).toHaveLength(LINK_CONTEXT_TEXT_CAP);
    expect(link?.text?.startsWith("[[Long B]] ")).toBe(true);
    expect(link?.truncated).toBe(true);
    expect(contextOf(d, "Long B.md")).not.toHaveProperty("truncated");
  });

  it("leaves the output unchanged when the flag is absent or false", async () => {
    const { link_context, context_truncated, ...withFlag } = await scan(POINTERS);
    v.cleanup();
    const without = await scan(POINTERS, { include_context: undefined });
    v.cleanup();
    const off = await scan(POINTERS, { include_context: false });
    expect(link_context).toBeDefined();
    expect(context_truncated).toBeUndefined();
    expect(JSON.stringify(without)).toBe(JSON.stringify(withFlag));
    expect(JSON.stringify(off)).toBe(JSON.stringify(withFlag));
    expect(Object.keys(without)).not.toContain("link_context");
  });
});

describe("find_link_cycles: include_context, access", () => {
  it("never takes text from a note the caller may not read", async () => {
    const d = await scan(
      {
        ...ring("pub/Open", "[[Open B]]\nsee [[Hidden]]\n", "[[Open C]]\n", "[[Open A]]\n"),
        "private/Hidden.md": "TOPSECRET [[Open A]]\n",
      },
      { min_length: 2 },
      {
        acl: { rules: [{ glob: "private/**", scopes: ["read:private"] }] },
        grantedScopes: new Set(["read:notes"]),
      },
    );
    expect(d.cycles).toHaveLength(1);
    expect(d.link_context?.at(0)).toHaveLength(3);
    expect(JSON.stringify(d)).not.toContain("TOPSECRET");
    expect(JSON.stringify(d)).not.toContain("private/");
  });
});

describe("find_link_cycles: include_context, with property", () => {
  it("in property mode the context is the property line", async () => {
    const files = ring(
      "Ring",
      '---\nsuperseded_by: "[[Ring B]]"\n---\nsee [[Ring B]] in the body\n',
      '---\nSuperseded_By:\n  - "[[Ring C]]"\n  - "[[Ring C]]"\nrelated: "[[Ring C]]"\n---\n',
      '---\nsuperseded_by: "[[Ring A]]"\n---\n',
    );
    const d = await scan(files, { property: "superseded_by" });
    expect(contextOf(d, "Ring A.md")).toEqual({
      from: "Ring A.md",
      to: "Ring B.md",
      line: 2,
      text: 'superseded_by: "[[Ring B]]"',
      property: "superseded_by",
    });
    // Only the links written in the property count: the `related` one does not add to `more`.
    expect(contextOf(d, "Ring B.md")).toMatchObject({
      line: 3,
      property: "Superseded_By",
      more: 1,
    });
    v.cleanup();
    const every = await scan(files);
    expect(contextOf(every, "Ring A.md")).toMatchObject({ line: 2, more: 1 });
    expect(contextOf(every, "Ring B.md")).toMatchObject({ line: 3, more: 2 });
  });
});

describe("find_link_cycles: include_context, with index_names", () => {
  it("with index_names the loops are the same and each gains its context", async () => {
    const files = {
      "docs/index.md": "[[docs/Page A]]\n",
      "docs/Page A.md": "back to [[docs/index]] and on to [[docs/Page B]]\n",
      "docs/Page B.md": "see [[docs/Page C]]\n",
      "docs/Page C.md": "see [[docs/Page A]]\n",
    };
    const d = await scan(files, { index_names: ["index"], min_length: 2 });
    v.cleanup();
    const plain = await scan(files, {
      index_names: ["index"],
      min_length: 2,
      include_context: false,
    });
    expect(d.cycles).toEqual(plain.cycles);
    expect(d.ignored_index_links).toBe(plain.ignored_index_links);
    expect(d.link_context?.at(0)?.map((l) => l.text)).toEqual([
      "back to [[docs/index]] and on to [[docs/Page B]]",
      "see [[docs/Page C]]",
      "see [[docs/Page A]]",
    ]);
  });
});

describe("find_link_cycles: include_context, byte budget", () => {
  it("stops adding text at the byte budget and says so", async () => {
    const line = "é".repeat(LINK_CONTEXT_TEXT_CAP - 12);
    const files: Record<string, string> = {};
    for (let i = 10; i < 70; i++)
      Object.assign(
        files,
        ring(`T${i}`, `[[T${i} B]] ${line}\n`, `[[T${i} C]] ${line}\n`, `[[T${i} A]] ${line}\n`),
      );
    const d = await scan(files);
    const links = (d.link_context ?? []).flat();
    const bytes = links.reduce((n, l) => n + Buffer.byteLength(l.text ?? ""), 0);
    expect(d.cycles).toHaveLength(60);
    expect(d.link_context).toHaveLength(60);
    expect(links).toHaveLength(180);
    expect(d.context_truncated).toBe(true);
    expect(bytes).toBeLessThanOrEqual(LINK_CONTEXT_BYTE_BUDGET);
    expect(bytes).toBeGreaterThan(LINK_CONTEXT_BYTE_BUDGET / 2);
    const cut = links.findIndex((l) => l.text === undefined);
    expect(cut).toBeGreaterThan(0);
    expect(links.slice(cut)).toEqual(links.slice(cut).map(({ from, to }) => ({ from, to })));
  });
});
