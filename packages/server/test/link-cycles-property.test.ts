// find_link_cycles `property` (Refs #1332): loops in one frontmatter property's links, such as
// `superseded_by`, where A replaced by B and B replaced by A is a data error.
import { afterEach, describe, expect, it } from "vitest";
import { makeTestVault, type TestVault } from "./m1-helpers";

type Cycles = { total: number; cycles: string[][]; skipped_shorter: number };

const withProps = (props: Record<string, string[]>, body = ""): string => {
  const lines = Object.entries(props).map(
    ([key, targets]) => `${key}: [${targets.map((t) => `"[[${t}]]"`).join(", ")}]`,
  );
  return `---\n${lines.join("\n")}\n---\n${body}\n`;
};

const FILES: Record<string, string> = {
  // A pair in superseded_by.
  "Old A.md": withProps({ superseded_by: ["Old B"] }),
  "Old B.md": withProps({ superseded_by: ["Old A"] }),
  // A loop of three in superseded_by, one note with two targets.
  "Ring A.md": withProps({ superseded_by: ["Ring B", "Leaf"] }),
  "Ring B.md": withProps({ superseded_by: ["Ring C"] }),
  "Ring C.md": withProps({ superseded_by: ["Ring A"] }),
  "Leaf.md": "no links",
  // A loop of three in body links only.
  "Body A.md": "[[Body B]]",
  "Body B.md": "[[Body C]]",
  "Body C.md": "[[Body A]]",
  // A pair that closes through two different properties.
  "Mix A.md": withProps({ superseded_by: ["Mix B"] }),
  "Mix B.md": withProps({ related: ["Mix A"] }),
};

let v: TestVault;
afterEach(() => v?.cleanup());

async function scan(input: Record<string, unknown> = {}): Promise<Cycles> {
  v = makeTestVault({ files: FILES });
  const r = await v.call("find_link_cycles", { vault: "test", limit: 100, ...input });
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.data as Cycles;
}

const rings = (d: Cycles): string[] => d.cycles.map((c) => c.slice(0, -1).join(" > ")).sort();
const PROPERTY_LOOPS = ["Old A.md > Old B.md", "Ring A.md > Ring B.md > Ring C.md"];

describe("find_link_cycles: property", () => {
  it("lists only loops whose every link sits in the property, pairs included", async () => {
    const d = await scan({ property: "superseded_by" });
    expect(rings(d)).toEqual(PROPERTY_LOOPS);
    expect(d.total).toBe(2);
  });

  it("matches the property name without regard to case", async () => {
    expect(rings(await scan({ property: "Superseded_By" }))).toEqual(PROPERTY_LOOPS);
  });

  it("an explicit min_length still applies", async () => {
    const d = await scan({ property: "superseded_by", min_length: 3 });
    expect(rings(d)).toEqual(["Ring A.md > Ring B.md > Ring C.md"]);
    expect(d.skipped_shorter).toBe(1);
  });

  it("a property no note uses has no loops", async () => {
    expect((await scan({ property: "replaces" })).total).toBe(0);
  });

  it("without property every link counts and pairs are skipped by default", async () => {
    const d = await scan();
    expect(rings(d)).toEqual([
      "Body A.md > Body B.md > Body C.md",
      "Ring A.md > Ring B.md > Ring C.md",
    ]);
    expect(d.skipped_shorter).toBe(2);
  });
});
