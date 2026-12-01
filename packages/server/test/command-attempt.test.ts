import { expect, it, vi } from "vitest";
import { runCommandAttempt } from "../src/tools/m4/command-attempt";

it("marks an attempt before invoking the chosen command route", async () => {
  const mark = vi.fn();
  const send = vi.fn(async () => {
    expect(mark).toHaveBeenCalledOnce();
    return { acknowledged: true };
  });
  await expect(runCommandAttempt(send, mark)).resolves.toEqual({ acknowledged: true });
  expect(send).toHaveBeenCalledOnce();
});

it("reports an uncertain completion without retrying the selected route", async () => {
  const send = vi.fn(async () => {
    throw new Error("no acknowledgement");
  });
  await expect(runCommandAttempt(send)).rejects.toMatchObject({
    code: "indeterminate_outcome",
    retryable: false,
  });
  expect(send).toHaveBeenCalledOnce();
});
