// Managed review from end to end, through the composition root and over HTTP: a deployment is
// started from its config file, an agent with a token from the server's own authorization server
// asks to overwrite a note, the designated reviewer approves in the browser with a passkey, and the
// agent's identical call then writes the note. Every other managed review suite builds the caller
// context or the wiring by hand; nothing here does.
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  AFTER,
  approveInBrowser,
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
  type Switches,
  simulateManagedFilesystem,
  tokenFor,
} from "./managed-review-e2e-fixture";
import { stallTimeout } from "./stall-timeouts";

// The deployment template is checked for real, against the paths it fixes: only the two
// directories differ here, because a test cannot own /data.
vi.mock("../src/runtime/managed-review-config", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/runtime/managed-review-config")>();
  return {
    assertManagedReviewConfig: (config: ServerConfig, mode: string | undefined) => {
      const vaults = config.vaults.map((vault) => ({ ...vault, path: "/data/vault" }));
      real.assertManagedReviewConfig({ ...config, cacheDir: "/data/cache", vaults }, mode);
    },
  };
});
// The ownership lease needs the native Linux addon and the deployment's mount layout. What it
// installs on success is installed here, once for the process as the lease is.
vi.mock("../src/runtime/managed-review-ownership", async () => {
  const ownership = await import("../src/vault/managed-write-ownership");
  const { VaultRegistry } = await import("../src/vault/registry");
  return {
    acquireManagedReviewOwnership: (config: ServerConfig, mode: string | undefined) => {
      if (!mode) return;
      const { root } = new VaultRegistry(config.vaults).resolve("v1");
      if (!ownership.hasManagedReviewOwnership(root))
        ownership.installManagedWriteOwnership(root, () => true);
    },
  };
});

const ON: Switches = { marker: "1", rootKey: true, vaultKey: true };
const SENT =
  `This change was sent for review. Nothing was changed.\nReview page: ${REVIEW_PAGE}\n` +
  "After the reviewer approves it there, send the identical call again, without an elicit_token. " +
  "A reply in chat is not approval. The token steps below still work as before.";
const PROMPT =
  "This change was sent for review. Nothing was changed. " +
  "Open the review page to approve or decline it. Answering this prompt is not approval.";
const REVIEWED = ["requested", "approved", "execution_started", "execution_completed"];
/** One review ended by a shutdown, then the same call after the restart, ended the same way. */
const ENDED_TWICE = ["requested", "invalidated", "requested", "invalidated"];

// Argon2id for the operator password, six boots and the browser flows: seconds, not milliseconds.
const BUDGET = stallTimeout(30_000);
vi.setConfig({ testTimeout: BUDGET });
const site = makeSite();
const jar = new Jar();
const held = { writer: "", other: "", hash: "", ordinary: [] as string[] };
let authenticator: Awaited<ReturnType<typeof enrolPasskey>>;

const callers = (server: Server) => {
  const writer = { server, token: held.writer };
  return {
    plain: { ...writer, capabilities: NO_PROMPTS },
    link: { ...writer, capabilities: LINK_PROMPTS },
    other: { server, token: held.other, capabilities: NO_PROMPTS },
  };
};

/** What three callers are answered, byte for byte: the body of each HTTP response. */
async function answers(server: Server): Promise<string[]> {
  const who = callers(server);
  const replies = [
    await overwrite(who.plain, NOTES.plain, held.hash),
    await overwrite(who.link, NOTES.link, held.hash),
    await overwrite(who.other, NOTES.shared, held.hash),
  ];
  for (const reply of replies) expect(reply.status).toBe(200);
  return replies.map((reply) => reply.raw);
}

/** The ordinary refusal with the review notice under its first line, and nothing else moved. */
function withNotice(ordinary: string, notice: string): string {
  const [head, ...rest] = ordinary.split("\n");
  return [head, notice, ...rest].join("\n");
}

const textOf = (raw: string): string =>
  (JSON.parse(raw) as { result: { content: { text: string }[] } }).result.content[0]?.text ?? "";

beforeAll(async () => {
  simulateManagedFilesystem();
  await claimOperator(site);
  await boundOperatorToVault(site);
  const server = await boot(site, {});
  try {
    const browser = browserOf(server);
    held.writer = await tokenFor(browser, jar, "writer", SCOPES);
    await tokenFor(browser, jar, "reader", "read:notes");
    held.other = await tokenFor(browser, jar, "other", SCOPES);
    authenticator = await enrolPasskey(browser, jar);
    await designateReviewer(site);
    held.hash = await readHash(callers(server).plain, NOTES.plain);
    held.ordinary = await answers(server);
  } finally {
    await server.close();
  }
}, BUDGET);

afterAll(() => {
  site.cleanup();
});

it("refuses an ordinary deployment's overwrite with no mention of review", () => {
  expect(held.ordinary).toHaveLength(3);
  for (const raw of held.ordinary) {
    expect(textOf(raw)).toContain("Error [elicit_required]");
    expect(raw).not.toContain("review");
  }
});

it.each<[string, Switches]>([
  ["the deployment marker is absent", { rootKey: true, vaultKey: true }],
  ["the deployment key is off", { marker: "1", rootKey: false, vaultKey: true }],
  ["the vault key is off", { marker: "1", rootKey: true, vaultKey: false }],
])("answers as an ordinary deployment does and records no review when %s", async (_name, sw) => {
  const server = await boot(site, sw);
  try {
    expect(await answers(server)).toEqual(held.ordinary);
  } finally {
    await server.close();
  }
  expect(await auditEvents(site)).toEqual([]);
  for (const note of Object.values(NOTES)) expect(noteText(site, note)).toBe(BEFORE);
});

describe("with the deployment marker and both keys on", () => {
  let server: Server;
  let who: ReturnType<typeof callers>;

  beforeAll(async () => {
    server = await boot(site, ON);
    who = callers(server);
  }, BUDGET);

  afterAll(async () => {
    await server?.close();
  });

  /** Refused, approved by the reviewer in the browser, then written by the identical call. */
  async function reviewedWrite(caller: Caller, note: string, refusal: () => Promise<void>) {
    const before = await auditEvents(site);
    await refusal();
    expect(noteText(site, note)).toBe(BEFORE);
    expect((await auditEvents(site)).slice(before.length)).toEqual(["requested"]);
    await approveInBrowser(browserOf(server), jar, authenticator, note);
    expect(noteText(site, note)).toBe(BEFORE);
    const written = await overwrite(caller, note, held.hash);
    expect(written.refused, written.raw).toBe(false);
    expect(written.result.structuredContent).toMatchObject({ path: note, created: false });
    expect(noteText(site, note)).toBe(AFTER);
    expect((await auditEvents(site)).slice(before.length)).toEqual(REVIEWED);
    // The identical call once more: the hash it names is no longer the note's, and no review opens.
    const again = await overwrite(caller, note, held.hash);
    expect(again.text).toContain("Error [concurrent_modification]");
    expect((await auditEvents(site)).slice(before.length)).toEqual(REVIEWED);
  }

  it("tells a client without prompts where the review page is, and writes after approval", async () => {
    await reviewedWrite(who.plain, NOTES.plain, async () => {
      const refused = await overwrite(who.plain, NOTES.plain, held.hash);
      expect(refused.refused).toBe(true);
      expect(refused.text).toBe(withNotice(textOf(held.ordinary[0] ?? ""), SENT));
    });
  });

  it("shows a client that declares link prompts the review page, and writes after approval", async () => {
    await reviewedWrite(who.link, NOTES.link, async () => {
      const prompted = await overwrite(who.link, NOTES.link, held.hash);
      expect(prompted.refused).toBe(false);
      expect(prompted.result.resultType).toBe("input_required");
      expect(prompted.link).toEqual({
        method: "elicitation/create",
        params: { mode: "url", url: REVIEW_PAGE, message: PROMPT },
      });
      expect(prompted.raw).not.toContain("elicit_token");
    });
  });

  it("tells a second caller nothing about the first caller's pending review", async () => {
    const before = await auditEvents(site);
    const first = await overwrite(who.plain, NOTES.shared, held.hash);
    expect(first.text).toContain(REVIEW_PAGE);
    const second = await overwrite(who.other, NOTES.shared, held.hash);
    expect(second.raw).toBe(held.ordinary[2]);
    expect(second.raw).not.toContain("review");
    expect((await auditEvents(site)).slice(before.length)).toEqual(["requested"]);
    expect(noteText(site, NOTES.shared)).toBe(BEFORE);
  });
});

it("ends a pending review at shutdown, and opens a new one for the same call after a restart", async () => {
  const before = await auditEvents(site);
  // The head of the refusal and the notice under it: nothing about the review that just ended.
  const sent = withNotice(textOf(held.ordinary[0] ?? ""), SENT)
    .split("\n")
    .slice(0, 4);
  for (const history of [["requested", "invalidated"], ENDED_TWICE]) {
    const server = await boot(site, ON);
    try {
      const refused = await overwrite(callers(server).plain, NOTES.kept, held.hash);
      expect(refused.text.split("\n").slice(0, 4)).toEqual(sent);
    } finally {
      await server.close();
    }
    expect((await auditEvents(site)).slice(before.length)).toEqual(history);
  }
  expect(noteText(site, NOTES.kept)).toBe(BEFORE);
});
