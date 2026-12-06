// How this server was started, kept for one purpose: a client that spawned it over stdio runs on
// the same machine, so the mint command it is shown can name the real executable and config. The
// short `reliquary-tc elicit` form fails there whenever the server was started another way (for
// example `bun <path>/cli.js` with its config in the server's own environment). Recorded only for
// a stdio-only server and rendered only for the stdio caller, so no path reaches a remote client.
import type { existsSync } from "node:fs";

export interface LocalLaunch {
  /** The executable, then the script when there is one. Unquoted. */
  command: readonly string[];
  /** The config file or vault folder the server resolved. Unquoted. */
  target?: string;
  /** Started on Windows, where the line is most often pasted into PowerShell. */
  windows?: true;
}

let recorded: LocalLaunch | undefined;

export function setLocalLaunch(launch: LocalLaunch | undefined): void {
  recorded = launch;
}

/** The recorded launch, for the stdio caller only. */
export function localLaunchForCaller(caller: string | undefined): LocalLaunch | undefined {
  return caller === "stdio" ? recorded : undefined;
}

interface LaunchEnv {
  argv: readonly string[];
  execPath: string;
  exists: typeof existsSync;
  target?: string;
  /** `process.platform`. */
  platform?: string;
}

/** Record the launch at server start, only when stdio is the one transport served: with HTTP on,
 *  a caller is not known to share this machine, so nothing local is ever rendered. */
export function recordLocalLaunch(
  transports: { stdio: boolean; http: { enabled: boolean } },
  env: LaunchEnv,
): void {
  setLocalLaunch(transports.stdio && !transports.http.enabled ? localLaunchFor(env) : undefined);
}

/** A compiled binary reports a script path that is not a file on disk; it is its own command.
 *  Windows paths are written with forward slashes, which Windows accepts and no shell has to
 *  quote, so a path without spaces runs as printed in PowerShell, cmd and Git Bash alike. */
export function localLaunchFor(env: LaunchEnv): LocalLaunch {
  const windows = env.platform === "win32";
  const portable = (path: string) => (windows ? path.replaceAll("\\", "/") : path);
  const script = env.argv.slice(1, 2).filter((path) => env.exists(path));
  return {
    command: [env.execPath, ...script].map(portable),
    ...(env.target !== undefined ? { target: portable(env.target) } : {}),
    ...(windows ? { windows: true as const } : {}),
  };
}
