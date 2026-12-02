import { ChildProcess } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { encodeGitDiagnostic } from "../src/git-sync/diagnostics";
import type { GitSyncConfig } from "../src/git-sync/env";
import { createGitRunner, GitCommandError } from "../src/git-sync/git";
import { StatusStore } from "../src/git-sync/status";
import { superviseGitSync } from "../src/git-sync/supervise";
import { GitSync } from "../src/git-sync/sync";
import { makeTempDir } from "./tmp";

describe("Git diagnostic encoding", () => {
  it("preserves printable Unicode, paths and Git status markers", () => {
    const text = "[rejected] non-fast-forward: café C:\\vault\\note.md";
    expect(encodeGitDiagnostic(text)).toBe(text);
  });

  it.each([0x00, 0x09, 0x0a, 0x0d, 0x1b, 0x7f, 0x85, 0x9b, 0x2028, 0x202e, 0x2067])(
    "encodes control code point %i as visible text",
    (code) => {
      const expected = `\\u${code.toString(16).padStart(4, "0")}`;
      const encoded = encodeGitDiagnostic(String.fromCodePoint(code));
      expect(encoded).toBe(expected);
      expect(encodeGitDiagnostic(encoded)).toBe(expected);
    },
  );
});

describe("Git diagnostic boundaries", () => {
  it("keeps a normal multiline failure printable in status and logs", async () => {
    const dir = makeTempDir("git-diagnostic-");
    const config: GitSyncConfig = {
      url: join(dir, "unused-remote"),
      urlKind: "local",
      authorName: "Fixture",
      authorEmail: "fixture@example.test",
      pullIntervalMs: 1000,
      push: "off",
      vaultDir: dir,
      cacheDir: dir,
      stateDir: dir,
      sshKeyPath: join(dir, "unused-key"),
      knownHostsPath: join(dir, "unused-hosts"),
      askpassPath: join(dir, "unused-askpass"),
    };
    const runner = await createGitRunner(config, async (_file, args) => {
      if (args.includes("rev-parse")) return { stdout: "abc123\n", stderr: "" };
      throw Object.assign(new Error("fetch failed"), {
        code: 1,
        stderr: "remote: unavailable\nplease retry\n",
      });
    });
    const status = new StatusStore(dir);
    await status.initialize();
    const logs: string[] = [];
    const sync = new GitSync(config, runner, status, "main", (line) => logs.push(line));
    const error = await sync.syncOnce().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitCommandError);
    expect(error).toMatchObject({
      stderr: "remote: unavailable\\u000aplease retry",
      exitCode: 1,
    });
    const message = "git fetch failed: remote: unavailable\\u000aplease retry";
    expect(JSON.parse(await readFile(status.path, "utf8"))).toMatchObject({
      lastError: message,
      head: "abc123",
    });
    expect(logs).toEqual([`[git-sync] error ${message}`]);
    expect(await runner.run(["rev-parse", "HEAD"])).toBe("abc123\n");
  });

  it("renders a normal multiline supervisor failure on one line", async () => {
    const child = new ChildProcess();
    vi.spyOn(child, "kill").mockImplementation(() => {
      child.emit("exit", 0, null);
      return true;
    });
    const logger = vi.fn();
    const status = await superviseGitSync({
      shutdown: new AbortController().signal,
      boot: async () => ({
        run: async () => {
          throw new Error("loop stopped\nretry later");
        },
      }),
      spawnServer: () => child,
      logger,
    });
    expect(status).toBe(1);
    expect(logger).toHaveBeenCalledWith(
      "[git-sync] error loop Error: loop stopped\\u000aretry later",
    );
  });
});
