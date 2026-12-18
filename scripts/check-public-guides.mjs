import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Offline source check. The ci-wiki job runs scripts/wiki.mjs against the live page.
const overview = "https://docs.the40thieves.dev/reliquary-tc";
const project = "https://the40thieves.dev/reliquary-tc/";
for (const [page, md] of Object.entries({
  Home: readFileSync("docs/wiki/Home.md", "utf8"),
  Sidebar: readFileSync("docs/wiki/_Sidebar.md", "utf8"),
  Footer: readFileSync("docs/wiki/_Footer.md", "utf8"),
})) {
  for (const url of [overview, project])
    assert.ok(md.includes("](" + url + ")"), page + " needs " + url);
}
const hub = JSON.parse(readFileSync("hub.json", "utf8"));
const { goldenSetSize } = JSON.parse(readFileSync("docs/project-facts.json", "utf8"));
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
