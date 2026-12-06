import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PendingReviewStore } from "../src/auth/review-pending";
import { provisionOauthDb } from "../src/db/provision";
import { installManagedWriteOwnership } from "../src/vault/managed-write-ownership";
import { writeNoteAtomic } from "../src/vault/notes-io";
import { contentHash } from "../src/vault/paths";
import { captureExactNoteReplacement, managedReviewEffectMatches } from "../src/vault/persist-note";
import { openMemoryDb } from "./helpers";
import { preparedReviewFixture } from "./review-fixture";
import { makeTempDir, rmTemp } from "./tmp";

type Db = ReturnType<typeof openMemoryDb>;

const NOW = 1_800_000_000_000;

function expectOwnedRecheck(root: string, db: Db): PendingReviewStore {
  const path = join(root, "agenda.md");
  const before = "# Original agenda\r\n";
  const current = { vaultId: "main", root, rel: "agenda.md", content: "# Revised agenda\n" };
  writeNoteAtomic(path, before);
  const effect = captureExactNoteReplacement({ ...current, expectedBefore: contentHash(before) });
  if (!effect) throw new Error("fixture capture unavailable");
  provisionOauthDb(db);
  const store = new PendingReviewStore(db);
  const prepared = preparedReviewFixture(effect, "operator");
  const now = NOW;
  expect(managedReviewEffectMatches(effect, current)).toBe(false);
  expect(store.add(prepared, now)).toBeUndefined();
  let owned = true;
  installManagedWriteOwnership(root, () => owned);
  expect(managedReviewEffectMatches(effect, current)).toBe(true);
  expect(store.add(prepared, now)).toBeDefined();
  expect(store.expire(now)).toBe(0);
  expect(managedReviewEffectMatches(effect, { ...current, content: "# Another revision\n" })).toBe(
    false,
  );
  expect(readFileSync(path, "utf8")).toBe(before);
  writeNoteAtomic(path, "# Current agenda\n");
  expect(managedReviewEffectMatches(effect, current)).toBe(false);
  expect(store.expire(now + 1)).toBe(1);
  expect(store.add(prepared, now + 1)).toBeUndefined();
  expect(readFileSync(path, "utf8")).toBe("# Current agenda\n");
  writeNoteAtomic(path, before);
  expect(managedReviewEffectMatches(effect, current)).toBe(true);
  expect(store.add(prepared, now + 2)).toBeDefined();
  owned = false;
  expect(managedReviewEffectMatches(effect, current)).toBe(false);
  expect(store.expire(now + 3)).toBe(1);
  expect(db.prepare("SELECT event FROM review_audit ORDER BY id").all()).toEqual([
    { event: "requested" },
    { event: "invalidated" },
    { event: "requested" },
    { event: "invalidated" },
  ]);
  expect(readFileSync(path, "utf8")).toBe(before);
  owned = true;
  return store;
}

function expectCapacityAdmission(root: string, capacity: PendingReviewStore): void {
  const loadAt = NOW + 900_003;
  const largeBefore = "a".repeat(32 * 1024);
  const largeAfter = "b".repeat(32 * 1024);
  const admissionStart = performance.now();
  for (let i = 0; i < 10; i++) {
    const rel = `fixture-${i}.md`;
    writeNoteAtomic(join(root, rel), largeBefore);
    const data = preparedReviewFixture(
      { vaultId: "main", root, rel, before: largeBefore, after: largeAfter },
      "operator",
    );
    const caller = { ...data.caller, callerSub: `fixture-${i}` };
    expect(capacity.add({ ...data, caller, currentCaller: () => caller }, loadAt)).toBeDefined();
  }
  const admissionMs = performance.now() - admissionStart;
  const sweeps: number[] = [];
  for (let i = 1; i <= 20; i++) {
    const start = performance.now();
    expect(capacity.expire(loadAt + i * 15_000)).toBe(0);
    sweeps.push(performance.now() - start);
  }
  console.info(
    `managed review fixture: 10 x 64 KiB, admission ${admissionMs.toFixed(1)} ms, max cleanup ${Math.max(...sweeps).toFixed(1)} ms`,
  );
  expect(capacity.expire(loadAt + 900_000)).toBe(10);
}

it("rechecks the exact replacement only in a currently owned review vault without writing", () => {
  const root = realpathSync(makeTempDir("managed-review-effect-"));
  const db = openMemoryDb();
  try {
    const store = expectOwnedRecheck(root, db);
    expectCapacityAdmission(root, store);
  } finally {
    db.close();
    rmTemp(root);
  }
});
