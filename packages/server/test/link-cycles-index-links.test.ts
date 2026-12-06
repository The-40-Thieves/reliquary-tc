// find_link_cycles `index_names` (Refs #1332): links between a folder's index note and the notes
// in that folder or below are left out of the loops, so the loops worth fixing are not buried.
import { afterEach, describe, expect, it } from "vitest";
import { makeTestVault, type TestVault } from "./m1-helpers";

type Cycles = { total: number; cycles: string[][]; ignored_index_links?: number };

const links = (...targets: string[]): string => targets.map((t) => `[[${t}]]`).join(" ");

/** A folder whose index lists three notes; each note links up to it and on to the next note. */
function hubFolder(folder: string, index: string): Record<string, string> {
  const at = (name: string): string => `${folder}/${name}`;
  return {
    [`${at(index)}.md`]: links(at("Alpha"), at("Beta"), at("Gamma")),
    [`${at("Alpha")}.md`]: links(at(index), at("Beta")),
    [`${at("Beta")}.md`]: links(at(index), at("Gamma")),
    [`${at("Gamma")}.md`]: links(at(index), at("Alpha")),
  };
}

let v: TestVault;
afterEach(() => v?.cleanup());

async function scan(files: Record<string, string>, input: Record<string, unknown> = {}) {
  v = makeTestVault({ files });
  const r = await v.call("find_link_cycles", { vault: "test", limit: 100, ...input });
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.data as Cycles;
}

const rings = (d: Cycles): string[] => d.cycles.map((c) => c.slice(0, -1).join(" > ")).sort();
const ONLY_NOTES = ["area/Alpha.md > area/Beta.md > area/Gamma.md"];

describe("find_link_cycles: index_names", () => {
  it("without index_names the index loops are listed and no count is reported", async () => {
    const d = await scan(hubFolder("area", "index"));
    expect(d.total).toBeGreaterThan(1);
    expect(rings(d).some((r) => r.includes("area/index.md"))).toBe(true);
    expect(d).not.toHaveProperty("ignored_index_links");
  });

  it("drops the links between an index note and the notes in its folder", async () => {
    const d = await scan(hubFolder("area", "index"), { index_names: ["index"] });
    expect(rings(d)).toEqual(ONLY_NOTES);
    expect(d.total).toBe(1);
    expect(d.ignored_index_links).toBe(6);
  });

  it("matches a name without regard to case or a trailing .md, and matches a glob", async () => {
    const files = hubFolder("area", "README");
    expect(rings(await scan(files, { index_names: ["readme.md"] }))).toEqual(ONLY_NOTES);
    v.cleanup();
    expect(rings(await scan(files, { index_names: ["READ*"] }))).toEqual(ONLY_NOTES);
  });

  it("{folder} names a note called like the folder that holds it", async () => {
    const d = await scan(hubFolder("area", "area"), { index_names: ["{folder}"] });
    expect(rings(d)).toEqual(ONLY_NOTES);
  });

  it("covers notes in subfolders of the index note's folder", async () => {
    const d = await scan(
      {
        "area/index.md": links("area/sub/One"),
        "area/sub/One.md": links("area/sub/Two"),
        "area/sub/Two.md": links("area/index"),
      },
      { index_names: ["index"] },
    );
    expect(d.total).toBe(0);
    expect(d.ignored_index_links).toBe(2);
  });

  it("keeps a loop that passes through an index note by links to other folders", async () => {
    const d = await scan(
      {
        "a/One.md": links("b/index"),
        "b/index.md": links("c/Two"),
        "c/Two.md": links("a/One"),
      },
      { index_names: ["index"] },
    );
    expect(rings(d)).toEqual(["a/One.md > b/index.md > c/Two.md"]);
    expect(d.ignored_index_links).toBe(0);
  });

  it("refuses a path, an empty list and more than 32 names", async () => {
    v = makeTestVault({ files: { "a.md": "x" } });
    const tooMany = Array.from({ length: 33 }, (_, i) => `n${i}`);
    for (const index_names of [["area/index"], [], tooMany]) {
      const r = await v.call("find_link_cycles", { vault: "test", index_names });
      expect(r.ok, JSON.stringify(index_names).slice(0, 40)).toBe(false);
    }
  });
});
