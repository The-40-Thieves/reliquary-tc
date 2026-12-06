// GH #1648: the printed `confirm with:` line must run as printed for a local stdio client, and one
// `elicit` run can mint for several refused calls.
import { ServerConfigSchema } from "@the-40-thieves/reliquary-tc-shared";
import { afterEach, describe, expect, it } from "vitest";
import { CliError } from "../src/cli/args";
import { mintElicitBatch, planElicitMint } from "../src/cli/commands/elicit-mint";
import { parseElicitMint } from "../src/cli/parse-elicit";
import { provisionCacheDb } from "../src/db/provision";
import { recordElicitRequest, verifyAndConsumeElicit } from "../src/elicit";
import { renderElicitMintCommand } from "../src/mcp/elicit-command";
import {
  localLaunchFor,
  localLaunchForCaller,
  recordLocalLaunch,
  setLocalLaunch,
} from "../src/mcp/elicit-launch";
import { formatErrorDetail } from "../src/mcp/error-rendering";
import { openMemoryDb } from "./helpers";

afterEach(() => setLocalLaunch(undefined));

describe("localLaunchFor", () => {
  it("names the runtime and the script when the script is a file on disk", () => {
    const launch = localLaunchFor({
      argv: ["bun", "/opt/app/dist/cli.js", "serve"],
      execPath: "/usr/bin/bun",
      exists: () => true,
      target: "/home/u/my vault/config.json",
    });
    expect(launch).toEqual({
      command: ["/usr/bin/bun", "/opt/app/dist/cli.js"],
      target: "/home/u/my vault/config.json",
    });
  });

  it("uses the executable alone for a compiled binary, whose script path is not on disk", () => {
    const launch = localLaunchFor({
      argv: ["reliquary-tc", "/$bunfs/root/cli"],
      execPath: "C:\\Tools\\reliquary-tc.exe",
      exists: () => false,
    });
    expect(launch).toEqual({ command: ["C:\\Tools\\reliquary-tc.exe"] });
  });
});

describe("a Windows launch", () => {
  const win = (execPath: string, target: string) =>
    localLaunchFor({
      argv: ["bun", String.raw`C:\app\dist\cli.js`],
      execPath,
      exists: () => true,
      target,
      platform: "win32",
    });
  const parts = { hash: "abc123", tool: "t", caller: "stdio" };

  it("writes paths with forward slashes, so a plain path needs no quoting in any shell", () => {
    const launch = win(String.raw`C:\Tools\bun.exe`, String.raw`D:\vault\config.json`);
    expect(launch).toEqual({
      command: ["C:/Tools/bun.exe", "C:/app/dist/cli.js"],
      target: "D:/vault/config.json",
      windows: true,
    });
    setLocalLaunch(launch);
    expect(renderElicitMintCommand(parts)).toBe(
      "C:/Tools/bun.exe C:/app/dist/cli.js elicit --hash abc123 --tool t --caller stdio " +
        "--config D:/vault/config.json",
    );
  });

  it("uses the PowerShell call operator when the executable has to be quoted", () => {
    setLocalLaunch(win(String.raw`C:\Program Files\bun\bun.exe`, String.raw`D:\vault`));
    expect(renderElicitMintCommand(parts).startsWith('& "C:/Program Files/bun/bun.exe" ')).toBe(
      true,
    );
  });

  it("leaves a POSIX path with a backslash in it alone", () => {
    const launch = localLaunchFor({
      argv: ["bun"],
      execPath: String.raw`/opt/odd\name/bun`,
      exists: () => false,
      platform: "linux",
    });
    expect(launch).toEqual({ command: [String.raw`/opt/odd\name/bun`] });
  });
});

describe("recordLocalLaunch", () => {
  const env = {
    argv: ["bun", "/opt/app/dist/cli.js"],
    execPath: "/usr/bin/bun",
    exists: () => true,
  };
  const transports = (stdio: boolean, http: boolean) => ({ stdio, http: { enabled: http } });

  it("records the launch for a stdio-only server", () => {
    recordLocalLaunch(transports(true, false), { ...env, target: "/v/config.json" });
    expect(localLaunchForCaller("stdio")).toEqual({
      command: ["/usr/bin/bun", "/opt/app/dist/cli.js"],
      target: "/v/config.json",
    });
  });

  it("records nothing once HTTP is served, where a caller is not known to be local", () => {
    recordLocalLaunch(transports(true, true), { ...env, target: "/v/config.json" });
    expect(localLaunchForCaller("stdio")).toBeUndefined();
  });

  it("records nothing when stdio is off", () => {
    recordLocalLaunch(transports(false, false), { ...env, target: "/v/config.json" });
    expect(localLaunchForCaller("stdio")).toBeUndefined();
  });
});

describe("renderElicitMintCommand with a local launch", () => {
  const parts = { hash: "abc123", tool: "bulk_set_property", vault: "v1" };
  const launch = {
    command: ["/usr/bin/bun", "/opt/app/dist/cli.js"],
    target: "/home/u/my vault/c.json",
  };

  it("renders the server's own command and config for a stdio caller", () => {
    setLocalLaunch(launch);
    expect(renderElicitMintCommand({ ...parts, caller: "stdio" })).toBe(
      "/usr/bin/bun /opt/app/dist/cli.js elicit --hash abc123 --tool bulk_set_property " +
        "--vault v1 --caller stdio --config '/home/u/my vault/c.json'",
    );
  });

  it("never shows the local command or path to any other caller", () => {
    setLocalLaunch(launch);
    const line = renderElicitMintCommand({ ...parts, caller: "alice" });
    expect(line.startsWith("reliquary-tc elicit ")).toBe(true);
    expect(line).not.toContain("/opt/app");
    expect(line).not.toContain("--config");
  });

  it("is unchanged when no launch was recorded", () => {
    expect(renderElicitMintCommand({ ...parts, caller: "stdio" })).toBe(
      "reliquary-tc elicit --hash abc123 --tool bulk_set_property --vault v1 --caller stdio",
    );
  });

  it("drops the config hint from the text instruction once the line carries --config", () => {
    const details = { args_hash: "abc123", tool: "write_note", vault: "v1", caller: "stdio" };
    const error = { code: "elicit_required", message: "m", retryable: false, details } as const;
    expect(formatErrorDetail(error)).toContain("(reads RELIQUARY_TC_CONFIG");
    setLocalLaunch(launch);
    const detail = formatErrorDetail(error);
    expect(detail).toContain("--config '/home/u/my vault/c.json'");
    expect(detail).not.toContain("(reads RELIQUARY_TC_CONFIG");
  });
});

describe("elicit with several --hash values", () => {
  it("parses every --hash, in order, in both flag forms", () => {
    const cmd = parseElicitMint(["--hash", "h1", "--hash=h2", "--tool", "t", "--hash", "h3"]);
    expect(cmd.hash).toBe("h1");
    expect(cmd.hashes).toEqual(["h1", "h2", "h3"]);
    expect(cmd.configPath).toBeUndefined();
  });

  it("keeps a positional config path apart from repeated --hash values", () => {
    expect(
      parseElicitMint(["--hash", "h1", "--hash", "h2", "--tool", "t", "cfg.json"]).configPath,
    ).toBe("cfg.json");
  });

  it("refuses --state-fp with more than one --hash", () => {
    expect(() =>
      parseElicitMint(["--hash", "h1", "--hash", "h2", "--tool", "t", "--state-fp", "fp"]),
    ).toThrow(CliError);
  });

  const cfg = ServerConfigSchema.parse({ vaults: [{ id: "main", path: "/vault" }] });
  const plans = (hashes: string[]) =>
    hashes.map((hash) => planElicitMint(cfg, { kind: "elicit-mint", hash, tool: "t" }));
  const dbWithRequests = (hashes: string[]) => {
    const db = openMemoryDb();
    provisionCacheDb(db);
    for (const argsHash of hashes)
      recordElicitRequest(db, { vaultId: "main", argsHash, caller: "stdio", stateFp: "" });
    return db;
  };

  it("mints one redeemable token per raised request", () => {
    const db = dbWithRequests(["h1", "h2"]);
    const minted = mintElicitBatch(db, plans(["h1", "h2"]));
    expect(minted.map((m) => m.argsHash)).toEqual(["h1", "h2"]);
    expect(new Set(minted.map((m) => m.token)).size).toBe(2);
    for (const m of minted)
      expect(verifyAndConsumeElicit(db, m.token, m.argsHash, "main", "stdio")).toBe(true);
  });

  it("mints nothing when any hash has no raised request", () => {
    const db = dbWithRequests(["h1"]);
    expect(() => mintElicitBatch(db, plans(["h1", "never-raised"]))).toThrow(/no raised request/i);
    const row = db.prepare("SELECT COUNT(*) AS n FROM elicit_tokens").get() as { n: number };
    expect(row.n).toBe(0);
  });
});
