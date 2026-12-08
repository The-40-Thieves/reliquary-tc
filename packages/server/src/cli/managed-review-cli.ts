import type { CliCommand } from "./args";

/** Keep independent one-shot operations out of the dedicated service deployment. */
export function assertManagedReviewCliCommand(
  command: CliCommand["kind"],
  mode: string | undefined,
): void {
  if (!mode) return;
  if (mode !== "1") throw new Error("managed review deployment: incompatible deployment mode");
  if (["serve", "auth", "doctor", "version", "help", "error"].includes(command)) return;
  throw new Error("managed review deployment: unsupported CLI command");
}
