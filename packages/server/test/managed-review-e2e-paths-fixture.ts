// The parts of a managed deployment the paths other than a plain approval need: a reviewer who
// stops between the steps of a decision, a clock that only moves forward, a storage fault on the
// audit log, and the operator's shell commands. Everything goes through the same listener and the
// same config file as ./managed-review-e2e-fixture.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { afterAll, beforeAll, expect, vi } from "vitest";
import { openOauthDb } from "../src/auth/oauth-db";
import { runAuthAsReviewers } from "../src/cli/commands/auth-as-reviewers";
import { resolveServeConfig } from "../src/cli/resolve-config";
import { get, post } from "./as-flow-harness";
import {
  AFTER,
  auditEvents,
  BEFORE,
  boot,
  boundOperatorToVault,
  browserOf,
  type Caller,
  claimOperator,
  designateReviewer,
  enrolPasskey,
  Jar,
  LINK_PROMPTS,
  makeSite,
  NO_PROMPTS,
  NOTES,
  noteText,
  overwrite,
  REVIEW_PAGE,
  readHash,
  SCOPES,
  type Server,
  type Site,
  type Switches,
  simulateManagedFilesystem,
  tokenFor,
} from "./managed-review-e2e-fixture";
import { stallTimeout } from "./stall-timeouts";

// A suite imports the deployment through this file only, so both mocks below are registered
// before the composition root loads. Importing ./managed-review-e2e-fixture first skips them, and
// the marked boot then fails on the template check.
// The template is checked for real against the paths it fixes; a test cannot own /data.
vi.mock("../src/runtime/managed-review-config", async (original) => {
  const real = await original<typeof import("../src/runtime/managed-review-config")>();
  const fixed = (config: ServerConfig): ServerConfig => ({
    ...config,
    cacheDir: "/data/cache",
    vaults: config.vaults.map((vault) => ({ ...vault, path: "/data/vault" })),
  });
  return {
    assertManagedReviewConfig: (config: ServerConfig, mode: string | undefined) =>
      real.assertManagedReviewConfig(fixed(config), mode),
  };
});
// The lease needs the native Linux addon and the mount layout. What it installs is installed here.
vi.mock("../src/runtime/managed-review-ownership", async () => {
  const held = await import("../src/vault/managed-write-ownership");
  const { VaultRegistry } = await import("../src/vault/registry");
  const acquire = (config: ServerConfig, mode: string | undefined): void => {
    const root = mode ? new VaultRegistry(config.vaults).resolve("v1").root : undefined;
    if (root && !held.hasManagedReviewOwnership(root))
      held.installManagedWriteOwnership(root, () => true);
  };
  return { acquireManagedReviewOwnership: acquire };
});

export type { Server };
/** The base fixture's own exports. A plain re-export list is not rewritten beside a hoisted mock. */
export const base = {
  AFTER,
  BEFORE,
  boot,
  LINK_PROMPTS,
  NOTES,
  noteText,
  overwrite,
  REVIEW_PAGE,
  readHash,
};
export const ON: Switches = { marker: "1", rootKey: true, vaultKey: true };
export const BUDGET = stallTimeout(30_000);
export const MINUTE = 60_000;
export type Choice = "approve" | "decline";
export type Stage = Awaited<ReturnType<typeof makeStage>>;
type AuditEvent = "approved" | "execution_started" | "execution_completed" | "execution_uncertain";
export const BOTH_PROMPTS = { elicitation: { form: {}, url: {} } };

const withPage = (lead: string): string =>
  `${lead} Nothing was changed.\nReview page: ${REVIEW_PAGE}\n` +
  "After the reviewer approves it there, send the identical call again, without an elicit_token. " +
  "A reply in chat is not approval. The token steps below still work as before.";
const INVALID = "The earlier review of this change is no longer valid.";
/** The paragraph a caller is told about its own review, word for word. */
export const TOLD = {
  sent: withPage("This change was sent for review."),
  expired: withPage("The earlier review of this change expired. A new review was requested."),
  invalidNew: withPage(`${INVALID} A new review was requested.`),
  invalid: `${INVALID} No new review was requested. Nothing was changed.`,
  declined: "The reviewer declined this change. No new review was requested. Nothing was changed.",
};

/** What a refusal says about review: the lines between its head and the ordinary body. */
export function noticeOf(text: string): string {
  const lines = text.split("\n");
  const body = lines.findIndex((line) => line.startsWith("Approval was not obtained"));
  return lines.slice(1, Math.max(body, 1)).join("\n");
}

/** A provisioned deployment: operator, passkey, designation, two callers and one ordinary answer. */
export async function makeStage() {
  simulateManagedFilesystem();
  const site = makeSite();
  const jar = new Jar();
  await claimOperator(site);
  await boundOperatorToVault(site);
  const server = await boot(site, {});
  try {
    const browser = browserOf(server);
    const writer = await tokenFor(browser, jar, "writer", SCOPES);
    await tokenFor(browser, jar, "reader", "read:notes");
    const other = await tokenFor(browser, jar, "other", SCOPES);
    const authenticator = await enrolPasskey(browser, jar);
    await designateReviewer(site);
    const plain = { server, token: writer, capabilities: NO_PROMPTS };
    const hash = await readHash(plain, NOTES.plain);
    // What an ordinary deployment answers a client without prompts and one with link prompts.
    const ordinary: string[] = [];
    for (const capabilities of [NO_PROMPTS, LINK_PROMPTS])
      ordinary.push((await overwrite({ ...plain, capabilities }, NOTES.plain, hash)).raw);
    return { site, jar, authenticator, writer, other, hash, ordinary, notes: 0 };
  } finally {
    await server.close();
  }
}

/** One provisioned deployment for a test file: made before its tests and removed after them. */
export function stageForFile(): Stage {
  vi.setConfig({ testTimeout: BUDGET });
  const stage = {} as Stage;
  beforeAll(async () => {
    Object.assign(stage, await makeStage());
  }, BUDGET);
  afterAll(() => {
    clock.restore();
    stage.site?.cleanup();
  });
  return stage;
}

/** A note no earlier scenario has touched, holding the same text as every other one. */
export function freshNote(stage: Stage): string {
  stage.notes += 1;
  const name = `case-${stage.notes}.md`;
  writeFileSync(join(stage.site.root, name), BEFORE);
  return name;
}

/** One boot of the deployment for one scenario: review admission bounds are per process. */
export async function serving<T>(
  stage: Stage,
  sw: Switches,
  scenario: (server: Server) => Promise<T>,
): Promise<T> {
  const server = await boot(stage.site, sw);
  try {
    return await scenario(server);
  } finally {
    await server.close();
  }
}

export const callerOf = (
  stage: Stage,
  server: Server,
  who: "writer" | "other" = "writer",
  capabilities: object = NO_PROMPTS,
): Caller => ({ server, token: stage[who], capabilities });

/** The audit events appended since `mark`, a count taken with `auditMark`. */
export async function auditSince(stage: Stage, mark: number): Promise<string[]> {
  return (await auditEvents(stage.site)).slice(mark);
}

export const auditMark = async (stage: Stage): Promise<number> =>
  (await auditEvents(stage.site)).length;

async function onOauthDb<T>(site: Site, use: (db: OauthDb) => T): Promise<T> {
  const opened = await openOauthDb(resolveServeConfig(site.configPath));
  try {
    return use(opened.db);
  } finally {
    opened.close();
  }
}
type OauthDb = Awaited<ReturnType<typeof openOauthDb>>["db"];

/** The audit log refuses the named events, as failing storage would. Returns the repair. */
export async function refuseAudit(
  stage: Stage,
  ...events: AuditEvent[]
): Promise<() => Promise<void>> {
  const refused = events.map((event) => `'${event}'`).join(", ");
  await onOauthDb(stage.site, (db) =>
    db.exec(
      `CREATE TRIGGER e2e_audit_fault BEFORE INSERT ON review_audit WHEN NEW.event IN (${refused})
       BEGIN SELECT RAISE(ABORT, 'fixture audit refusal'); END`,
    ),
  );
  return () => onOauthDb(stage.site, (db) => db.exec("DROP TRIGGER e2e_audit_fault"));
}

/** `reliquary-tc auth as reviewers revoke <id>`, run in this process against the config file. */
export async function revokeDesignation(stage: Stage): Promise<void> {
  const rows = await onOauthDb(stage.site, (db) =>
    db.prepare("SELECT id FROM reviewer_designations WHERE revoked_at IS NULL").all(),
  );
  const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    for (const { id } of rows as { id: string }[])
      await runAuthAsReviewers({
        kind: "auth",
        sub: "as-reviewers-revoke",
        configPath: stage.site.configPath,
        designationId: id,
      });
  } finally {
    out.mockRestore();
  }
}

/** A fresh note whose overwrite the writer has just sent for review, and the reviewer's browser. */
export async function requestReview(stage: Stage, server: Server, note = freshNote(stage)) {
  const mark = await auditMark(stage);
  const who = callerOf(stage, server);
  const sent = await overwrite(who, note, stage.hash);
  expect(noticeOf(sent.text)).toBe(TOLD.sent);
  const resend = () => overwrite(who, note, stage.hash);
  return { note, mark, who, resend, reviewer: reviewerOf(stage, server) };
}

/** The same, approved by the reviewer with the passkey. Nothing has been written yet. */
export async function approvedReview(stage: Stage, server: Server, note?: string) {
  const review = await requestReview(stage, server, note);
  expect(await review.reviewer.decide(review.note, "approve")).toEqual(DECIDED.approve);
  expect(noteText(stage.site, review.note)).toBe(BEFORE);
  return review;
}

export const DECIDED = {
  approve: { status: 200, body: { state: "approved" } },
  decline: { status: 200, body: { state: "declined" } },
  refused: { status: 404, body: { error: "review_unavailable" } },
};

/** The text between `marker` and the next double quote. */
function quoted(text: string, marker: string): string {
  const from = text.indexOf(marker);
  if (from < 0) return "";
  const start = from + marker.length;
  return text.slice(start, text.indexOf('"', start));
}

/** The reviewer's browser, one step at a time, so a scenario can stop between any two. */
export function reviewerOf(stage: Stage, server: Server) {
  const browser = browserOf(server);
  const inbox = async (): Promise<string> => (await get(browser, "/oauth/review", stage.jar)).text;
  const open = async (path: string) => {
    const forms = (await inbox()).split("<form");
    const form = forms.find((part) => part.includes(`Review v1 / ${path}<`)) ?? "";
    const fields = {
      review: quoted(form, 'name="review" value="'),
      csrf: quoted(form, 'name="csrf" value="'),
    };
    const shown = await post(browser, "/oauth/review/present", fields, stage.jar);
    return { review: fields.review, status: shown.res.status, page: shown.text };
  };
  type Opened = Awaited<ReturnType<typeof open>>;
  const step = async (at: Opened, choice: Choice, part: "options" | "finish", body: object) => {
    const res = await browser.app.request(browser.url(`/oauth/review/${choice}/${part}`), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: browser.issuer,
        cookie: stage.jar.header(),
        "x-review-handle": at.review,
        "x-review-csrf": quoted(at.page, `data-${choice}-${part}="`),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  /** The passkey is asked for and answers; nothing is sent back yet. */
  const sign = async (at: Opened, choice: Choice) => {
    const asked = await step(at, choice, "options", {});
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    type Asked = Parameters<typeof stage.authenticator.assert>[0];
    return { response: stage.authenticator.assert(asked.body as unknown as Asked) };
  };
  const finish = (at: Opened, choice: Choice, signed: object) => step(at, choice, "finish", signed);
  const decide = async (path: string, choice: Choice) => {
    const at = await open(path);
    return finish(at, choice, await sign(at, choice));
  };
  return { inbox, open, step, sign, finish, decide };
}

/**
 * The wall clock, moved forward only. The stores refuse a clock that steps back, so the shift is
 * kept until the file ends; timers are untouched and nothing waits.
 */
export const clock = {
  /** Stop the clock where it is, so every deadline set after this is an exact distance away. */
  hold(): void {
    if (!vi.isFakeTimers()) vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  },
  forward(ms: number): void {
    clock.hold();
    vi.setSystemTime(Date.now() + ms);
  },
  restore: (): void => {
    vi.useRealTimers();
  },
};
