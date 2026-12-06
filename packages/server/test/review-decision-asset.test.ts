import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { REVIEW_DECISION_JS } from "../src/auth/review-decision-asset";

function fixture(supported = true) {
  const handlers = new Map<string, (event: { isTrusted: boolean }) => Promise<void>>();
  const approve = {
    disabled: true,
    addEventListener: (_: string, callback: (event: { isTrusted: boolean }) => Promise<void>) =>
      handlers.set("approve", callback),
  };
  const decline = {
    disabled: true,
    addEventListener: (_: string, callback: (event: { isTrusted: boolean }) => Promise<void>) =>
      handlers.set("decline", callback),
  };
  const status = { textContent: "" };
  const attrs: Record<string, string> = {
    "data-review": "00000000-0000-4000-8000-000000000000",
    "data-expires": String(Date.now() + 900_000),
    "data-approve-options": "a".repeat(43),
    "data-approve-finish": "b".repeat(43),
    "data-decline-options": "c".repeat(43),
    "data-decline-finish": "d".repeat(43),
  };
  const nodes: Record<string, unknown> = {
    "review-decision": { getAttribute: (key: string) => attrs[key] },
    "review-approve": approve,
    "review-decline": decline,
    "review-status": status,
  };
  const fetch = vi.fn<() => Promise<{ ok: boolean; json?: () => Promise<unknown> }>>(async () => ({
    ok: false,
  }));
  const credential = vi.fn();
  runInNewContext(REVIEW_DECISION_JS, {
    document: { getElementById: (key: string) => nodes[key] },
    window: { isSecureContext: supported, addEventListener: vi.fn() },
    location: { protocol: "https:" },
    PublicKeyCredential: { parseRequestOptionsFromJSON: vi.fn() },
    navigator: { credentials: { get: credential } },
    fetch,
    AbortController,
    setTimeout: vi.fn(),
    clearTimeout: vi.fn(),
    Date,
  });
  return { handlers, approve, decline, status, fetch, credential };
}

it("does not request passkey options on load and does not automatically retry", async () => {
  const f = fixture();
  expect(f.approve.disabled).toBe(false);
  expect(f.decline.disabled).toBe(false);
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.credential).not.toHaveBeenCalled();
  await f.handlers.get("decline")?.({ isTrusted: true });
  expect(f.fetch).toHaveBeenCalledTimes(1);
  expect(f.fetch).toHaveBeenCalledWith(
    "/oauth/review/decline/options",
    expect.objectContaining({ method: "POST", cache: "no-store" }),
  );
  expect(f.credential).not.toHaveBeenCalled();
  expect(f.approve.disabled).toBe(true);
  expect(f.decline.disabled).toBe(true);
  expect(f.status.textContent).toContain("Decision not recorded");
});

it("keeps controls unavailable without a secure supported browser", () => {
  const f = fixture(false);
  expect(f.approve.disabled).toBe(true);
  expect(f.decline.disabled).toBe(true);
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.status.textContent).toContain("Passkey verification is unavailable");
});

it.each([
  { choice: "approve", state: "approved", message: "The note has not been written by this page." },
  { choice: "decline", state: "declined", message: "This review cannot authorize a write." },
  { choice: "approve", state: undefined, message: "Decision status is unknown." },
] as const)(
  "labels the $choice result without claiming execution",
  async ({ choice, state, message }) => {
    const f = fixture();
    f.fetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ userVerification: "required" }),
    });
    // UI-only response fixture. No authenticator or approval service is contacted.
    f.credential.mockResolvedValueOnce({ toJSON: () => ({ fixture: true }) });
    f.fetch.mockResolvedValueOnce(
      state ? { ok: true, json: async () => ({ state }) } : { ok: false },
    );
    await f.handlers.get(choice)?.({ isTrusted: true });
    expect(f.credential).toHaveBeenCalledTimes(1);
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.fetch).toHaveBeenLastCalledWith(
      `/oauth/review/${choice}/finish`,
      expect.objectContaining({ method: "POST", redirect: "error" }),
    );
    expect(f.status.textContent).toContain(message);
    expect(f.approve.disabled).toBe(true);
    expect(f.decline.disabled).toBe(true);
  },
);
