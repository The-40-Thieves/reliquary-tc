// Managed review through the composition root, when something around an approval gives way: the
// audit log refuses a row, the server restarts, the designation is withdrawn, or a switch is left
// unset. An approval that cannot be recorded, or that outlives what it rested on, writes nothing.
import { expect, it } from "vitest";
import {
  approvedReview,
  auditSince,
  base,
  callerOf,
  DECIDED,
  noticeOf,
  ON,
  refuseAudit,
  requestReview,
  revokeDesignation,
  type Server,
  serving,
  stageForFile,
  TOLD,
} from "./managed-review-e2e-paths-fixture";

const { AFTER, BEFORE, LINK_PROMPTS, NOTES, noteText, overwrite } = base;
const APPROVED = ["requested", "approved"];
const STARTED = [...APPROVED, "execution_started"];
const INDETERMINATE = "Error [indeterminate_outcome]";

const stage = stageForFile();
const on = <T>(scenario: (server: Server) => Promise<T>) => serving(stage, ON, scenario);

it.each<[string, object]>([
  ["neither key is set", { marker: "1" }],
  ["only the deployment key is set", { marker: "1", rootKey: true }],
  ["only the vault key is set", { marker: "1", vaultKey: true }],
])("answers as an ordinary deployment in a marked one where %s", async (_name, switches) => {
  const mark = (await auditSince(stage, 0)).length;
  const answers = await serving(stage, switches, async (server) => {
    const plain = await overwrite(callerOf(stage, server), NOTES.plain, stage.hash);
    const linking = callerOf(stage, server, "writer", LINK_PROMPTS);
    return [plain.raw, (await overwrite(linking, NOTES.plain, stage.hash)).raw];
  });
  expect(answers).toEqual(stage.ordinary);
  expect(await auditSince(stage, mark)).toEqual([]);
});

it("counts no approval the audit log could not record", () =>
  on(async (server) => {
    const { note, mark, resend, reviewer } = await requestReview(stage, server);
    const repair = await refuseAudit(stage, "approved");
    expect(await reviewer.decide(note, "approve")).toEqual(DECIDED.refused);
    await repair();
    const again = await resend();
    expect(again.refused).toBe(true);
    expect(noticeOf(again.text)).toBe(TOLD.invalidNew);
    expect(await auditSince(stage, mark)).toEqual(["requested", "invalidated", "requested"]);
    expect(noteText(stage.site, note)).toBe(BEFORE);
  }));

it("keeps an approval, and writes nothing, while the start of its execution cannot be recorded", () =>
  on(async (server) => {
    const { note, mark, resend } = await approvedReview(stage, server);
    const repair = await refuseAudit(stage, "execution_started");
    const blocked = await resend();
    expect([blocked.refused, noticeOf(blocked.text)]).toEqual([true, ""]);
    expect(noteText(stage.site, note)).toBe(BEFORE);
    expect(await auditSince(stage, mark)).toEqual(APPROVED);
    await repair();
    expect((await resend()).refused).toBe(false);
    expect(await auditSince(stage, mark)).toEqual([...STARTED, "execution_completed"]);
    expect(noteText(stage.site, note)).toBe(AFTER);
  }));

it("reports a written change as indeterminate when its completion cannot be recorded", () =>
  on(async (server) => {
    const { note, mark, resend } = await approvedReview(stage, server);
    const repair = await refuseAudit(stage, "execution_completed");
    const reply = await resend();
    await repair();
    expect(reply.refused).toBe(true);
    expect(reply.text).toContain(INDETERMINATE);
    expect(await auditSince(stage, mark)).toEqual([...STARTED, "execution_uncertain"]);
    expect(noteText(stage.site, note)).toBe(AFTER);
    // The review service closed itself: the next overwrite is refused with no word about review.
    const next = await requestClosed(server);
    expect([next.refused, next.raw.includes("review")]).toEqual([true, false]);
  }));

/** An overwrite of an untouched note, sent where no review is expected to open. */
function requestClosed(server: Server) {
  return overwrite(callerOf(stage, server), NOTES.kept, stage.hash);
}

it("settles an execution whose outcome was never recorded as uncertain at the next start", async () => {
  const { note, mark } = await on(async (server) => {
    const review = await approvedReview(stage, server);
    const repair = await refuseAudit(stage, "execution_completed", "execution_uncertain");
    const reply = await review.resend();
    expect(reply.text).toContain(INDETERMINATE);
    expect(await auditSince(stage, review.mark)).toEqual(STARTED);
    await repair();
    return review;
  });
  expect(await auditSince(stage, mark)).toEqual(STARTED);
  await on(async () => {
    expect(await auditSince(stage, mark)).toEqual([...STARTED, "execution_uncertain"]);
  });
  expect(noteText(stage.site, note)).toBe(AFTER);
});

it("drops an approval at shutdown, so the resend after a restart is reviewed again", async () => {
  const { note, mark } = await on((server) => approvedReview(stage, server));
  expect(await auditSince(stage, mark)).toEqual([...APPROVED, "invalidated"]);
  await on(async (server) => {
    const again = await overwrite(callerOf(stage, server), note, stage.hash);
    expect(again.refused).toBe(true);
    expect(noticeOf(again.text)).toBe(TOLD.sent);
    expect(await auditSince(stage, mark)).toEqual([...APPROVED, "invalidated", "requested"]);
    expect(noteText(stage.site, note)).toBe(BEFORE);
  });
});

// Last: the deployment has no reviewer designation after this.
it("refuses the resend of an approved change once the operator revoked the designation", () =>
  on(async (server) => {
    const { note, mark, resend } = await approvedReview(stage, server);
    await revokeDesignation(stage);
    const again = await resend();
    expect(again.refused).toBe(true);
    expect(noticeOf(again.text)).toBe(TOLD.invalid);
    expect(await auditSince(stage, mark)).toEqual([...APPROVED, "invalidated"]);
    expect(noteText(stage.site, note)).toBe(BEFORE);
    expect(noticeOf((await requestClosed(server)).text)).toBe("");
  }));
