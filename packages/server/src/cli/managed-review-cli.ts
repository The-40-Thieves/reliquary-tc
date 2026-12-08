import type { CliCommand } from "./args";
import { isUnusableInput } from "./resolve-config";

/** Keep independent one-shot operations out of the dedicated service deployment. */
export function assertManagedReviewCliCommand(
  command: CliCommand["kind"],
  mode: string | undefined,
): void {
  if (!mode) return;
  if (mode !== "1") throw new Error("managed review deployment: incompatible deployment mode");
  if (["serve", "auth", "version", "help", "error"].includes(command)) return;
  throw new Error("managed review deployment: unsupported CLI command");
}

/**
 * A marked `serve` boots only from a config it was handed, by argument or by RELIQUARY_TC_CONFIG.
 * Runs before the first-run fallback, which would otherwise write a config file ahead of the
 * marked config check. It reads no file and writes none.
 */
export function assertManagedReviewExplicitConfig(
  input: string | undefined,
  env: Record<string, string | undefined>,
  mode: string | undefined,
): void {
  if (!mode) return;
  if (input !== undefined && !isUnusableInput(input)) return;
  if ((env.RELIQUARY_TC_CONFIG?.length ?? 0) > 0) return;
  throw new Error(
    "managed review deployment: needs an explicit config. Pass the config path or set RELIQUARY_TC_CONFIG; a marked deployment never creates a config or loads the default one",
  );
}
