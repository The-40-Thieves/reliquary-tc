// A marked managed-review runtime for tests: the committed deployment template, the composition
// root (buildServerRuntime) and the deployment marker, with the two startup steps a test cannot
// perform replaced by the factories in managed-marked-runtime-mocks.ts.
import { readFileSync, realpathSync } from "node:fs";
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { vi } from "vitest";
import { finalizeConfig } from "../src/config/load";
import { buildServerRuntime, type ServerRuntime } from "../src/runtime/server-runtime";
import { makeTempDir, rmTemp } from "./tmp";

export const MARKER = "RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT";
export interface MarkedSite {
  vaultDir: string;
  cacheDir: string;
  cleanup(): void;
}

export function makeMarkedSite(): MarkedSite {
  // Resolved first: a Windows runner hands out short 8.3 temp paths the server would canonicalize.
  const vaultDir = realpathSync(makeTempDir("marked-runtime-vault-"));
  const cacheDir = realpathSync(makeTempDir("marked-runtime-cache-"));
  const cleanup = (): void => {
    for (const dir of [vaultDir, cacheDir]) {
      try {
        rmTemp(dir);
      } catch {
        // Best effort: a handle Windows still holds must not fail a passing file in teardown.
      }
    }
  };
  return { vaultDir, cacheDir, cleanup };
}

/**
 * deploy/config/managed-review.example.json with the two directories pointed at the site. `root`
 * and `vault` add keys the template leaves to the operator (an ACL, the two review keys).
 */
export function markedConfig(
  site: MarkedSite,
  add: { root?: Record<string, unknown>; vault?: Record<string, unknown> } = {},
): ServerConfig {
  const path = new URL("../../../deploy/config/managed-review.example.json", import.meta.url);
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  const [vault] = raw.vaults as Record<string, unknown>[];
  const config = finalizeConfig(
    {
      ...raw,
      ...add.root,
      cacheDir: site.cacheDir,
      vaults: [{ ...vault, ...add.vault, path: site.vaultDir }],
    },
    {},
  );
  // The composition root binds the HTTP listener while it builds. Keep it off the network: the
  // loopback address and any free port, where the template says every interface.
  config.transports.http.host = "127.0.0.1";
  config.transports.http.port = 0;
  return config;
}

/** Build (never start) the runtime with the marker set, as a marked `serve` would. */
export async function buildMarkedRuntime(config: ServerConfig): Promise<ServerRuntime> {
  vi.stubEnv(MARKER, "1");
  return buildServerRuntime(config, undefined);
}
