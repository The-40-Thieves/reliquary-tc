// How this server was started, kept for one purpose: a client that spawned it over stdio runs on
// the same machine, so the mint command it is shown can name the real executable and config. The
// short `reliquary-tc elicit` form fails there whenever the server was started another way (for
// example `bun <path>/cli.js` with its config in the server's own environment). Recorded only for
// a stdio-only server and rendered only for the stdio caller, so no path reaches a remote client.

export interface LocalLaunch {
  /** The executable, then the script when there is one. Unquoted. */
  command: readonly string[];
  /** The config file or vault folder the server resolved. Unquoted. */
  target?: string;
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
  exists: (path: string) => boolean;
  target?: string;
}

/** Record the launch at server start, only when stdio is the one transport served: with HTTP on,
 *  a caller is not known to share this machine, so nothing local is ever rendered. */
export function recordLocalLaunch(
  transports: { stdio: boolean; http: { enabled: boolean } },
  env: LaunchEnv,
): void {
  setLocalLaunch(transports.stdio && !transports.http.enabled ? localLaunchFor(env) : undefined);
}

/** A compiled binary reports a script path that is not a file on disk; it is its own command. */
export function localLaunchFor(env: LaunchEnv): LocalLaunch {
  const script = env.argv[1];
  const command =
    script !== undefined && env.exists(script) ? [env.execPath, script] : [env.execPath];
  return { command, ...(env.target !== undefined ? { target: env.target } : {}) };
}
