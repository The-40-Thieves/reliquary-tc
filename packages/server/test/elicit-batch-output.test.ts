// GH #1648: what `reliquary-tc elicit` prints for one and for several minted tokens, the repeated
// flag parser behind it, and how a Windows launch path is quoted.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CliError } from "../src/cli/args";
import { type ElicitMintPlan, writeMinted } from "../src/cli/commands/elicit-mint";
import { flagValues } from "../src/cli/flag-value";
import { renderElicitMintCommand } from "../src/mcp/elicit-command";
import { localLaunchFor, setLocalLaunch } from "../src/mcp/elicit-launch";

afterEach(() => {
  setLocalLaunch(undefined);
  vi.restoreAllMocks();
});

function capture(): { out: () => string; err: () => string } {
  const chunks = { out: "", err: "" };
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    chunks.out += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    chunks.err += String(chunk);
    return true;
  });
  return { out: () => chunks.out, err: () => chunks.err };
}

function minted(argsHash: string): { plan: ElicitMintPlan; token: string } {
  const plan = { vaultId: "main", toolName: "t", argsHash, caller: "stdio", ttlSeconds: 300 };
  return { plan, token: randomBytes(8).toString("hex") };
}

describe("writeMinted", () => {
  it("prints the bare token on stdout for one mint, as before", () => {
    const io = capture();
    const one = minted("h1");
    writeMinted([one], false);
    expect(io.out()).toBe(`${one.token}\n`);
    expect(io.err()).toContain("args_hash=h1");
  });

  it("prints one `<args_hash> <token>` line per mint for several", () => {
    const io = capture();
    const [a, b] = [minted("h1"), minted("h2")];
    writeMinted([a, b], false);
    expect(io.out()).toBe(`h1 ${a.token}\nh2 ${b.token}\n`);
  });

  it("prints one object under --json for one mint, and an array for several", () => {
    const io = capture();
    const [a, b] = [minted("h1"), minted("h2")];
    writeMinted([a], true);
    expect(JSON.parse(io.out())).toMatchObject({ token: a.token, args_hash: "h1", vault: "main" });
    const second = capture();
    writeMinted([a, b], true);
    expect(JSON.parse(second.out()).map((m: { args_hash: string }) => m.args_hash)).toEqual([
      "h1",
      "h2",
    ]);
  });
});

describe("flagValues", () => {
  it("collects both forms in argv order and allows a leading dash only in the = form", () => {
    expect(flagValues(["--hash", "a", "x", "--hash=-b", "--hash", "c"], "--hash")).toEqual([
      "a",
      "-b",
      "c",
    ]);
    expect(flagValues(["--tool", "t"], "--hash")).toEqual([]);
  });

  it("refuses a flag with no value, or one followed by another flag", () => {
    expect(() => flagValues(["--hash"], "--hash")).toThrow(CliError);
    expect(() => flagValues(["--hash", "--tool"], "--hash")).toThrow(CliError);
  });
});

describe("Windows quoting of a launch path", () => {
  const parts = { hash: "abc123", tool: "t", caller: "stdio" };
  const win = (execPath: string, target: string) =>
    setLocalLaunch(
      localLaunchFor({ argv: ["bun"], execPath, exists: () => false, target, platform: "win32" }),
    );

  it("double-quotes a config path with a space, which cmd, PowerShell and Git Bash all read", () => {
    win(String.raw`C:\Tools\reliquary-tc.exe`, String.raw`D:\My Vault\config.json`);
    expect(renderElicitMintCommand(parts)).toBe(
      "C:/Tools/reliquary-tc.exe elicit --hash abc123 --tool t --caller stdio " +
        '--config "D:/My Vault/config.json"',
    );
  });

  it("keeps single quotes for a path a double-quoted string would expand", () => {
    win(String.raw`C:\Tools\reliquary-tc.exe`, String.raw`D:\$data\my vault`);
    expect(renderElicitMintCommand(parts)).toContain("--config 'D:/$data/my vault'");
  });

  it("does not use Windows quoting for a launch recorded elsewhere", () => {
    setLocalLaunch({ command: ["/usr/bin/bun"], target: "/home/u/my vault" });
    expect(renderElicitMintCommand(parts)).toContain("--config '/home/u/my vault'");
  });
});
