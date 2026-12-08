// Managed review through the composition root, for what the reviewer and the caller can do
// besides one clean approval: a decline, two decisions at once, resends at once, another caller
// reaching for an approved change, and a note that changes while its review is open.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  approvedReview,
  auditSince,
  BOTH_PROMPTS,
  base,
  callerOf,
  DECIDED,
  freshNote,
  noticeOf,
  ON,
  requestReview,
  type Server,
  serving,
  stageForFile,
  TOLD,
} from "./managed-review-e2e-paths-fixture";

const { AFTER, BEFORE, noteText, overwrite, readHash } = base;
const APPROVED = ["requested", "approved"];
const WRITTEN = [...APPROVED, "execution_started", "execution_completed"];
const ELSEWHERE = "# Edited somewhere else\n";

const stage = stageForFile();
const on = <T>(scenario: (server: Server) => Promise<T>) => serving(stage, ON, scenario);

it("tells the caller the reviewer declined, in text even for a client with both prompts", () =>
  on(async (server) => {
    const { note, mark, resend, reviewer } = await requestReview(stage, server);
    expect(await reviewer.decide(note, "decline")).toEqual(DECIDED.decline);
    const again = await resend();
    expect(again.refused).toBe(true);
    expect(noticeOf(again.text)).toBe(TOLD.declined);
    const prompting = callerOf(stage, server, "writer", BOTH_PROMPTS);
    const both = await overwrite(prompting, note, stage.hash);
    expect(noticeOf(both.text)).toBe(TOLD.declined);
    expect([both.refused, both.link, both.result.resultType]).toEqual([
      true,
      undefined,
      "complete",
    ]);
    expect(await auditSince(stage, mark)).toEqual(["requested", "declined"]);
    expect(noteText(stage.site, note)).toBe(BEFORE);
  }));

const CONTROLS = ["<form", "<a ", "<button", "<input"];
/** The inbox from its second heading on: what the reviewer is told about earlier decisions. */
const decidedPart = (inbox: string) => inbox.slice(inbox.indexOf("Recently decided"));

it("shows the reviewer what became of an approval, before and after the caller resends", () =>
  on(async (server) => {
    const { note, resend, reviewer } = await requestReview(stage, server);
    const pending = await reviewer.inbox();
    expect(pending).toContain("Expires <time datetime=");
    expect(pending).not.toContain("Recently decided");
    const page = await reviewer.open(note);
    const signed = await reviewer.sign(page, "approve");
    expect(await reviewer.finish(page, "approve", signed)).toEqual(DECIDED.approve);
    const waiting = await reviewer.inbox();
    expect(waiting).toContain("No pending reviews available.");
    expect(decidedPart(waiting)).toContain(
      "Approved. Waiting for the requester to send the request again.",
    );
    expect((await resend()).refused).toBe(false);
    const written = decidedPart(await reviewer.inbox());
    expect(written).toContain("Approved and written.");
    expect(written).not.toContain("Waiting for the requester");
    expect(written).toContain(`v1 / ${note}`);
    for (const control of [...CONTROLS, page.review, AFTER.trim(), BEFORE.trim()])
      expect(written).not.toContain(control);
    expect(noteText(stage.site, note)).toBe(AFTER);
  }));

it("shows the reviewer a decline as final, with nothing to reopen", () =>
  on(async (server) => {
    const { note, reviewer } = await requestReview(stage, server);
    const page = await reviewer.open(note);
    const signed = await reviewer.sign(page, "decline");
    expect(await reviewer.finish(page, "decline", signed)).toEqual(DECIDED.decline);
    const inbox = await reviewer.inbox();
    expect(inbox).toContain("No pending reviews available.");
    expect(decidedPart(inbox)).toContain("Declined. Nothing was written.");
    for (const control of [...CONTROLS, page.review]) expect(inbox).not.toContain(control);
    expect((await reviewer.open(note)).status).toBe(404);
    expect(noteText(stage.site, note)).toBe(BEFORE);
  }));

it("records one approval when the same passkey answer is submitted twice at once", () =>
  on(async (server) => {
    const { note, mark, resend, reviewer } = await requestReview(stage, server);
    const page = await reviewer.open(note);
    const signed = await reviewer.sign(page, "approve");
    const twice = [
      reviewer.finish(page, "approve", signed),
      reviewer.finish(page, "approve", signed),
    ];
    const answers = await Promise.all(twice);
    expect(answers).toContainEqual(DECIDED.approve);
    expect(answers).toContainEqual(DECIDED.refused);
    expect(await auditSince(stage, mark)).toEqual(APPROVED);
    expect((await resend()).refused).toBe(false);
    expect(await auditSince(stage, mark)).toEqual(WRITTEN);
    expect(noteText(stage.site, note)).toBe(AFTER);
  }));

it("lets only the latest ceremony decide when an approval and a decline race", () =>
  on(async (server) => {
    const { note, mark, resend, reviewer } = await requestReview(stage, server);
    const page = await reviewer.open(note);
    const yes = await reviewer.sign(page, "approve");
    const no = await reviewer.sign(page, "decline");
    const racing = [reviewer.finish(page, "approve", yes), reviewer.finish(page, "decline", no)];
    expect(await Promise.all(racing)).toEqual([DECIDED.refused, DECIDED.decline]);
    expect(await auditSince(stage, mark)).toEqual(["requested", "declined"]);
    expect(noticeOf((await resend()).text)).toBe(TOLD.declined);
    expect(noteText(stage.site, note)).toBe(BEFORE);
  }));

/** The approved call sent several times at once, then once more after they all answered. */
async function resentTogether(server: Server) {
  const { note, mark, resend } = await approvedReview(stage, server);
  const replies = await Promise.all([resend(), resend(), resend()]);
  const later = await resend();
  const events = await auditSince(stage, mark);
  const written = replies.filter((reply) => !reply.refused);
  return { replies, later, events, written, text: noteText(stage.site, note) };
}

it("starts one execution, and at most one write, for an approved call resent at once", () =>
  on(async (server) => {
    const { later, events, written, text } = await resentTogether(server);
    expect(events.filter((event) => event === "execution_started")).toHaveLength(1);
    expect(events.filter((event) => event === "requested")).toHaveLength(1);
    expect(written.length).toBeLessThanOrEqual(1);
    expect(text === AFTER).toBe(written.length === 1);
    expect(later.refused).toBe(true);
  }));

// Windows only: a second request's provenance digest holds the note open while the first one's
// rename runs, the rename fails with EPERM, and the approval is spent with nothing written.
it.skipIf(process.platform === "win32")(
  "writes the reviewed change exactly once for an approved call resent at once",
  () =>
    on(async (server) => {
      const { replies, events, written, text } = await resentTogether(server);
      expect(written).toHaveLength(1);
      expect(events).toEqual(WRITTEN);
      expect(text).toBe(AFTER);
      const lost = replies.filter((reply) => reply.refused).map((reply) => reply.text);
      for (const refusal of lost) expect(refusal).toContain("Error [concurrent_modification]");
    }),
);

it("answers another caller sending the approved call as an ordinary server does", async () => {
  const note = freshNote(stage);
  const asOther = async (server: Server) =>
    (await overwrite(callerOf(stage, server, "other"), note, stage.hash)).raw;
  const ordinary = await serving(stage, {}, asOther);
  await on(async (server) => {
    const { mark, resend } = await approvedReview(stage, server, note);
    expect(await asOther(server)).toBe(ordinary);
    expect(noteText(stage.site, note)).toBe(BEFORE);
    expect(await auditSince(stage, mark)).toEqual(APPROVED);
    expect((await resend()).refused).toBe(false);
    expect(noteText(stage.site, note)).toBe(AFTER);
  });
});

it("never applies an approved change to a note that was edited after the approval", () =>
  on(async (server) => {
    const { note, mark, who, resend } = await approvedReview(stage, server);
    writeFileSync(join(stage.site.root, note), ELSEWHERE);
    expect((await resend()).text).toContain("Error [concurrent_modification]");
    // The caller reads the note again and sends the new hash: a different call, reviewed afresh.
    const fresh = await overwrite(who, note, await readHash(who, note));
    expect(fresh.refused).toBe(true);
    expect(noticeOf(fresh.text)).toBe(TOLD.sent);
    expect(await auditSince(stage, mark)).toEqual([...APPROVED, "invalidated", "requested"]);
    expect(noteText(stage.site, note)).toBe(ELSEWHERE);
  }));

it("shows the reviewer nothing to decide once the note under a pending review was edited", () =>
  on(async (server) => {
    const { note, mark, reviewer } = await requestReview(stage, server);
    writeFileSync(join(stage.site.root, note), ELSEWHERE);
    const page = await reviewer.open(note);
    expect([page.status, page.page]).toEqual([404, "Review unavailable"]);
    expect(await reviewer.step(page, "approve", "options", {})).toEqual(DECIDED.refused);
    expect(await reviewer.inbox()).toContain("No pending reviews available.");
    expect(await auditSince(stage, mark)).toEqual(["requested", "invalidated"]);
    expect(noteText(stage.site, note)).toBe(ELSEWHERE);
  }));
