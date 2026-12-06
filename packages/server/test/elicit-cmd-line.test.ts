// GH #1648: on Windows the printed mint command targets PowerShell. Where Command Prompt needs a
// different spelling, the refusal carries a second line for it.
import { afterEach, describe, expect, it } from "vitest";
import { cmdMintCommandFromDetails } from "../src/mcp/elicit-command";
import { localLaunchFor, setLocalLaunch } from "../src/mcp/elicit-launch";
import { formatErrorDetail } from "../src/mcp/error-rendering";

afterEach(() => setLocalLaunch(undefined));

const details = { args_hash: "abc123", tool: "write_note", vault: "v1", caller: "stdio" };
const error = { code: "elicit_required", message: "m", retryable: false, details } as const;
const win = (execPath: string, target: string) =>
  setLocalLaunch(
    localLaunchFor({ argv: ["bun"], execPath, exists: () => false, target, platform: "win32" }),
  );

describe("the Command Prompt line", () => {
  it("drops the call operator when the executable path has a space", () => {
    win(String.raw`C:\Program Files\bun\bun.exe`, String.raw`D:\vault`);
    const cmd =
      '"C:/Program Files/bun/bun.exe" elicit --hash abc123 --tool write_note --vault v1 ' +
      "--caller stdio --config D:/vault";
    expect(cmdMintCommandFromDetails(details)).toBe(cmd);
    const text = formatErrorDetail(error);
    expect(text).toContain(`confirm with: & "C:/Program Files/bun/bun.exe" elicit `);
    expect(text).toContain(`\nin Command Prompt: ${cmd}`);
  });

  it("double-quotes a path the PowerShell line had to single-quote", () => {
    win(String.raw`C:\Tools\reliquary-tc.exe`, String.raw`D:\$data\my vault`);
    expect(cmdMintCommandFromDetails(details)).toBe(
      "C:/Tools/reliquary-tc.exe elicit --hash abc123 --tool write_note --vault v1 " +
        '--caller stdio --config "D:/$data/my vault"',
    );
  });

  it("is absent when one line already runs in both shells", () => {
    win(String.raw`C:\Tools\reliquary-tc.exe`, String.raw`D:\My Vault\config.json`);
    expect(cmdMintCommandFromDetails(details)).toBeUndefined();
    expect(formatErrorDetail(error)).not.toContain("in Command Prompt:");
  });

  it("is absent off Windows, for another caller, and with no recorded launch", () => {
    expect(cmdMintCommandFromDetails(details)).toBeUndefined();
    setLocalLaunch({ command: ["/usr/bin/my bun"], target: "/home/u/my vault" });
    expect(cmdMintCommandFromDetails(details)).toBeUndefined();
    win(String.raw`C:\Program Files\bun\bun.exe`, String.raw`D:\vault`);
    expect(cmdMintCommandFromDetails({ ...details, caller: "alice" })).toBeUndefined();
    expect(cmdMintCommandFromDetails({ tool: "write_note" })).toBeUndefined();
  });
});
