// Shared by the tests that put bytes which are not UTF-8 in a vault and check a tool leaves them alone.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolResult } from "@the-40-thieves/reliquary-tc-shared";
import { expect } from "vitest";
import type { Database } from "../src/db/types";
import { issueElicitToken } from "../src/elicit";
import type { CallerContext } from "../src/mcp/registry";

export interface BytesVault {
  root: string;
  id: string;
  db: Database;
  cleanup(): void;
  call(
    name: string,
    input: Record<string, unknown>,
    over?: Partial<CallerContext>,
  ): Promise<ToolResult>;
}

/** Text as Windows-1252 or Latin-1 stores it: the lone 0xE9 of "café" is not UTF-8. */
export const latin1 = (text: string): Buffer => Buffer.from(text, "latin1");

export const bytesOf = (v: BytesVault, rel: string): Buffer => readFileSync(join(v.root, rel));

/** Calls the tool, confirming when it asks. */
export async function confirmed(
  v: BytesVault,
  toolName: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const input = { vault: v.id, ...args };
  const first = await v.call(toolName, input);
  if (first.ok || first.error.code !== "elicit_required") return first;
  const { args_hash: argsHash } = first.error.details as { args_hash: string };
  const token = { vaultId: v.id, toolName, argsHash, caller: "test" };
  return v.call(toolName, input, { elicitToken: issueElicitToken(v.db, token) });
}

export function refusal(r: ToolResult): { message: string; details?: Record<string, unknown> } {
  if (r.ok) throw new Error(`expected a refusal, got ${JSON.stringify(r.data)}`);
  expect(r.error.code, r.error.message).toBe("invalid_input");
  return r.error as { message: string; details?: Record<string, unknown> };
}

export function dataOf(r: ToolResult): Record<string, unknown> {
  if (!r.ok) throw new Error(`expected ok, got ${JSON.stringify(r.error)}`);
  return r.data as Record<string, unknown>;
}
