import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";

/**
 * Whether managed review is switched on for one vault: the deployment marker
 * mode, the deployment key and that vault's key must all be set. Nothing
 * consults this yet, so a true answer admits and executes nothing.
 */
export function isManagedReviewEnabled(
  config: ServerConfig,
  mode: string | undefined,
  vaultId: string,
): boolean {
  if (mode !== "1" || config.managedReview.enabled !== true) return false;
  const vault = config.vaults.find((candidate) => candidate.id === vaultId);
  return vault?.managedReview?.enabled === true;
}
