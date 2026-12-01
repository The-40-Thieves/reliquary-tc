import { describe, expect, it } from "vitest";
import { provisionCacheDb } from "../src/db/provision";
import { offloadToTask } from "../src/mcp/task-budget";
import { oauthTaskCaller } from "../src/mcp/task-owner-identity";
import { cancelOwnedTask, findOwnedJob } from "../src/mcp/tasks";
import { JobQueue } from "../src/scheduler/job-queue";
import { openMemoryDb } from "./helpers";

describe("OAuth task ownership identity", () => {
  const grant = {
    caller: "account",
    clientId: "client-one",
    scopes: new Set(["read:notes", "write:notes"]),
    persona: "operator",
  };

  it("is stable across equivalent grants with different scope ordering", () => {
    expect(oauthTaskCaller(grant)).toBe(
      oauthTaskCaller({ ...grant, scopes: new Set([...grant.scopes].reverse()) }),
    );
  });

  it("assigns distinct ownership keys to distinct client grants", () => {
    const keys = [
      oauthTaskCaller(grant),
      oauthTaskCaller({ ...grant, clientId: "client-two" }),
      oauthTaskCaller({ ...grant, caller: "another-account" }),
      oauthTaskCaller({ ...grant, scopes: new Set(["read:notes"]) }),
      oauthTaskCaller({ ...grant, persona: "reader" }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("stores the grant's ownership key while retaining the account in the worker snapshot", async () => {
    const db = openMemoryDb();
    provisionCacheDb(db);
    const queue = new JobQueue(db);
    const caller = oauthTaskCaller(grant);
    const owner = { vaultId: "main", caller };
    const result = await offloadToTask(
      { queue, clientPollsTasks: true },
      {
        tool: "fixture",
        args: {},
        ctx: {
          db,
          caller: grant.caller,
          taskCaller: caller,
          vaultId: owner.vaultId,
          authenticated: true,
          grantedScopes: grant.scopes,
        },
      },
    );
    const id = (result as unknown as { taskId: string }).taskId;
    const job = findOwnedJob(queue, id, owner);
    expect(job?.caller).toBe(caller);
    expect(job?.payload).toMatchObject({ caller: grant.caller, taskCaller: caller });
    expect(cancelOwnedTask(queue, id, owner)?.cancelRequested).toBe(true);
  });
});
