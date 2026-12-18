import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (file) => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const overview = "https://docs.the40thieves.dev/reliquary-tc";
const project = "https://the40thieves.dev/reliquary-tc/";
for (const page of ["Home", "_Sidebar", "_Footer"]) {
  const md = read("docs/wiki/" + page + ".md");
  for (const url of [overview, project])
    assert.ok(md.includes("](" + url + ")"), page + " needs " + url);
}
const hub = JSON.parse(read("hub.json"));
const { goldenSetSize } = JSON.parse(read("docs/project-facts.json"));
assert.ok(Number.isSafeInteger(goldenSetSize) && goldenSetSize > 0);
assert.equal(hub.docs_url, overview);
assert.equal(
  hub.claim.text,
  "The multi-hop retrieval evaluation uses a golden set of " + goldenSetSize + " queries.",
);
assert.equal(
  hub.claim.source,
  "https://github.com/The-40-Thieves/reliquary-tc/blob/main/docs/project-facts.json",
);
console.log("Verified the Wiki destinations and retrieval evidence.");
