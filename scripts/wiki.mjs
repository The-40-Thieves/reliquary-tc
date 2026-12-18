import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";

const links = [
  "https://the40thieves.dev/reliquary-tc/",
  "https://docs.the40thieves.dev/reliquary-tc",
  "https://docs.the40thieves.dev/reliquary-tc/getting-started/install",
];
const url = "https://github.com/The-40-Thieves/reliquary-tc/wiki";
// A missing link or a 404 can be a cached pre-publication response. Allow
// bounded propagation time. Redirects (including an uninitialized Wiki
// returning to the repo) must never count as a successful public read.
for (let attempt = 0; attempt < 6; attempt++) {
  try {
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200);
    const html = await response.text();
    const start = html.indexOf('id="wiki-body"');
    assert.ok(start >= 0, "Missing rendered Wiki body");
    const body = html.slice(start).split('id="wiki-footer"')[0];
    for (const link of links)
      assert.ok(body.includes('href="' + link + '"'), "Missing rendered link " + link);
    console.log("Verified", url);
    break;
  } catch (error) {
    if (attempt === 5) throw error;
    await sleep(10000);
  }
}
