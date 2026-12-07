// Live admission and execution of a reviewed write_note, driven through the two production wiring
// functions (wireM1Tools and wireTransports) and the late binding between them.
import { expect, it, vi } from "vitest";
import { buildServerRuntime } from "../src/runtime/server-runtime";
import {
  type Admission,
  AFTER,
  addNote,
  approve,
  BEFORE,
  type Binding,
  baseParts,
  type Claim,
  cleanups,
  events,
  NOTE,
  noteText,
  ON,
  outstanding,
  owned,
  refused,
  reviewConfig,
  type Store,
  type Switch,
  seedReviewer,
  send,
  wired,
  wireTools,
} from "./managed-review-live-fixture";
import { preparedReviewFixture } from "./review-fixture";

// The composition root refuses to boot a managed deployment off its Linux mount layout, so the
// deployment preconditions are stubbed and only the marker is real.
vi.mock("../src/runtime/managed-review-config", () => ({ assertManagedReviewConfig: () => {} }));
vi.mock("../src/runtime/managed-review-ownership", () => ({
  acquireManagedReviewOwnership: () => {},
}));

it("admits one pending review when the marker and both keys are on", async () => {
  const h = await wired(ON);
  refused(await send(h));
  expect(events(h)).toEqual(["requested"]);
  expect(outstanding(h)).toMatchObject([{ vaultId: "v1", path: NOTE }]);
  expect(noteText(h)).toBe(BEFORE);
});

it("coalesces an identical outstanding request instead of admitting it twice", async () => {
  const h = await wired(ON);
  const first = refused(await send(h));
  const again = refused(await send(h));
  expect(again).toEqual(first);
  expect(events(h)).toEqual(["requested"]);
  expect(outstanding(h)).toHaveLength(1);
});

it.each([
  ["the deployment marker is absent", { ...ON, marker: undefined }],
  ["the deployment key is off", { ...ON, rootKey: false }],
  ["the vault key is off", { ...ON, vaultKey: false }],
])("admits nothing when %s", async (_name, sw) => {
  const h = await wired(sw);
  refused(await send(h));
  expect(events(h)).toEqual([]);
  expect(outstanding(h)).toEqual([]);
  expect(noteText(h)).toBe(BEFORE);
});

it("executes the approved identical resend and records the completed execution", async () => {
  const h = await wired(ON);
  refused(await send(h));
  await approve(h);
  expect(noteText(h)).toBe(BEFORE);
  const result = await send(h);
  if (!result.ok) throw new Error(`reviewed write refused: ${result.error.code}`);
  expect(result.data).toMatchObject({ path: NOTE, created: false, mode_used: "overwrite" });
  expect(noteText(h)).toBe(AFTER);
  expect(events(h)).toEqual(["requested", "approved", "execution_started", "execution_completed"]);
  refused(await send(h));
  expect(noteText(h)).toBe(AFTER);
  expect(events(h).filter((event) => event === "execution_started")).toHaveLength(1);
});

/** The refusal as it is serialized for a client. The private review notice is not part of it. */
const sent = (refusal: ReturnType<typeof refused>) => JSON.parse(JSON.stringify(refusal));

it("serializes the admitting call's refusal exactly as a server without the feature does", async () => {
  const plain = await wired({ ...ON, marker: undefined });
  const live = await wired(ON);
  const expected = refused(await send({ ...plain, sub: live.sub }));
  const admitted = refused(await send(live));
  expect(events(live)).toEqual(["requested"]);
  expect(admitted.message).toBe(expected.message);
  expect(JSON.stringify(admitted)).toBe(JSON.stringify(expected));
  expect(sent(admitted)).toEqual(expected);
});

it("neither admits nor claims once the review service has closed", async () => {
  const h = await wired(ON);
  addNote(h, "later.md");
  const first = sent(refused(await send(h)));
  await approve(h);
  owned.held = false;
  expect(refused(await send(h))).toEqual(first);
  refused(await send(h, "v1", "later.md"));
  expect(noteText(h)).toBe(BEFORE);
  expect(events(h).filter((event) => event === "requested")).toHaveLength(1);
  expect(events(h)).not.toContain("execution_started");
  const unbind = h.admission && vi.spyOn(h.admission, "unbind");
  await h.wiring.close();
  expect(unbind).toHaveBeenCalledTimes(1);
  expect(refused(await send(h))).toEqual(first);
  expect(events(h)).not.toContain("execution_started");
});

it("stops admitting for later calls when a key is turned off in the running config", async () => {
  const h = await wired(ON);
  addNote(h, "second.md");
  addNote(h, "third.md");
  refused(await send(h));
  const vault = h.cfg.vaults[0];
  if (!vault) throw new Error("fixture vault unavailable");
  vault.managedReview = { enabled: false };
  refused(await send(h, "v1", "second.md"));
  vault.managedReview = { enabled: true };
  h.cfg.managedReview.enabled = false;
  refused(await send(h, "v1", "third.md"));
  expect(events(h)).toEqual(["requested"]);
});

it("admits nothing for either vault of a two-vault server through the real preparation", async () => {
  const h = await wired({ ...ON, second: false });
  refused(await send(h, "v1"));
  refused(await send(h, "v2"));
  expect(events(h)).toEqual([]);
  expect(outstanding(h)).toEqual([]);
});

// The gate alone: the production tool wiring around a recording stand-in for the review service,
// so a call that reaches the service at all is visible.
function recorded(sw: Switch) {
  const cfg = reviewConfig(sw);
  const base = baseParts(cfg);
  const admission = wireTools(base, sw.marker);
  const state = { open: true, claim: undefined as Claim | undefined };
  const binding = {
    available: vi.fn(() => state.open),
    prepare: vi.fn<Binding["prepare"]>((plan) =>
      preparedReviewFixture(
        { vaultId: plan.v.id, root: plan.v.root, rel: plan.rel, before: BEFORE, after: AFTER },
        "operator",
      ),
    ),
    store: {
      admit: vi.fn<Store["admit"]>(() => ({ reviewId: "review", created: true })),
      status: vi.fn<Store["status"]>(() => undefined),
      claimExecution: vi.fn<Store["claimExecution"]>(() => state.claim),
      finishExecution: vi.fn<Store["finishExecution"]>(() => "completed"),
    },
  };
  admission?.bind(binding);
  return { ...base, admission, binding, state, sub: "writer-sub" };
}

function reached(r: ReturnType<typeof recorded>) {
  const { prepare, store } = r.binding;
  return {
    prepared: prepare.mock.calls.map(([plan]) => plan.v.id),
    admitted: store.admit.mock.calls.map(([prepared]) => prepared.effect.vaultId),
    claims: store.claimExecution.mock.calls.length,
  };
}

const NOTHING = { prepared: [], admitted: [], claims: 0 };

function live(r: ReturnType<typeof recorded>): Admission {
  if (!r.admission) throw new Error("managed review admission is not wired");
  return r.admission;
}

it("reaches the review service for a vault whose keys are on", async () => {
  const r = recorded({ ...ON, second: false });
  live(r);
  refused(await send(r, "v1"));
  expect(reached(r)).toEqual({ prepared: ["v1", "v1"], admitted: ["v1"], claims: 1 });
});

it("does not reach the review service for a second vault whose key is off", async () => {
  const r = recorded({ ...ON, second: false });
  live(r);
  refused(await send(r, "v1"));
  const before = reached(r);
  refused(await send(r, "v2"));
  expect(reached(r)).toEqual(before);
  expect(before.admitted).toEqual(["v1"]);
});

it("checks the called vault, not the first one, when only the second vault is on", async () => {
  const r = recorded({ ...ON, vaultKey: false, second: true });
  live(r);
  refused(await send(r, "v1"));
  expect(reached(r)).toEqual(NOTHING);
  refused(await send(r, "v2"));
  expect(reached(r).admitted).toEqual(["v2"]);
});

it.each([
  ["the deployment key is off", { ...ON, rootKey: false }],
  ["the vault key is off", { ...ON, vaultKey: false }],
])("does not reach the review service when %s", async (_name, sw) => {
  const r = recorded(sw);
  live(r);
  refused(await send(r));
  expect(reached(r)).toEqual(NOTHING);
  expect(r.binding.available).not.toHaveBeenCalled();
});

it.each([undefined, "", "0", "true"])("builds no admission when the marker is %j", (marker) => {
  const base = baseParts(reviewConfig(ON));
  expect(wireTools(base, marker)).toBeUndefined();
  expect(base.registry.has("write_note")).toBe(true);
});

it("does not prepare, admit or claim while the review service is not open", async () => {
  const r = recorded(ON);
  live(r);
  r.state.open = false;
  refused(await send(r));
  expect(reached(r)).toEqual(NOTHING);
  r.state.open = true;
  refused(await send(r));
  expect(reached(r).admitted).toEqual(["v1"]);
});

it("stops reaching the review service once a key is turned off or the binding is cleared", async () => {
  const r = recorded(ON);
  const admission = live(r);
  refused(await send(r));
  const before = reached(r);
  r.cfg.managedReview.enabled = false;
  refused(await send(r));
  expect(reached(r)).toEqual(before);
  r.cfg.managedReview.enabled = true;
  admission.unbind();
  refused(await send(r));
  expect(reached(r)).toEqual(before);
});

it.each([
  ["the availability check", (r: ReturnType<typeof recorded>) => r.binding.available],
  ["preparation", (r: ReturnType<typeof recorded>) => r.binding.prepare],
  ["admission", (r: ReturnType<typeof recorded>) => r.binding.store.admit],
  ["the claim", (r: ReturnType<typeof recorded>) => r.binding.store.claimExecution],
])("keeps the native refusal and writes nothing when %s throws", async (_name, pick) => {
  const r = recorded(ON);
  live(r);
  const plain = recorded({ ...ON, marker: undefined });
  pick(r).mockImplementation(() => {
    throw new Error("fixture review service failure");
  });
  const result = refused(await send(r));
  expect(result).toEqual(refused(await send(plain)));
  expect(noteText(r)).toBe(BEFORE);
});

it("records the outcome on the store that issued the claim, even after the binding is cleared", () => {
  const r = recorded(ON);
  const admission = live(r);
  const root = r.vaultRegistry.resolve("v1").root;
  const effect = { vaultId: "v1", root, rel: NOTE, before: BEFORE, after: AFTER };
  const prepared = preparedReviewFixture(effect, "operator");
  r.state.claim = { reviewId: "review", effect };
  const claim = admission.execution.claim(prepared, 1);
  expect(claim).toBe(r.state.claim);
  admission.unbind();
  if (!claim) throw new Error("fixture claim unavailable");
  expect(admission.execution.finish(claim, "completed", 2)).toBe("completed");
  expect(r.binding.store.finishExecution).toHaveBeenCalledWith(claim, "completed", 2);
  expect(admission.execution.finish({ ...claim }, "completed", 3)).toBe("uncertain");
});

it("does not claim for a vault whose key is off, whatever the prepared request names", () => {
  const r = recorded({ ...ON, second: false });
  const admission = live(r);
  const root = r.vaultRegistry.resolve("v2").root;
  const effect = { vaultId: "v2", root, rel: NOTE, before: BEFORE, after: AFTER };
  r.state.claim = { reviewId: "review", effect };
  expect(admission.execution.claim(preparedReviewFixture(effect, "operator"), 1)).toBeUndefined();
  expect(r.binding.store.claimExecution).not.toHaveBeenCalled();
});

it.each([
  ["admits through the composition root with the marker set", "1", ["requested"]],
  ["admits nothing through the composition root without the marker", undefined, []],
])("%s", async (_name, marker, expected) => {
  const cfg = reviewConfig(ON);
  const reviewer = await seedReviewer(cfg);
  if (marker) vi.stubEnv("RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT", marker);
  cleanups.push(() => {
    vi.unstubAllEnvs();
  });
  const runtime = await buildServerRuntime(cfg, undefined);
  cleanups.push(() => runtime.close("test cleanup"));
  const base = baseParts(cfg);
  refused(await send({ ...base, registry: runtime.registry, sub: reviewer.user.sub }));
  expect(events(reviewer)).toEqual(expected);
  expect(noteText(base)).toBe(BEFORE);
});
