import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";

/** Both config keys are on for this vault: the deployment key and the vault's own. */
export function managedReviewKeysOn(config: ServerConfig, vaultId: string): boolean {
  if (config.managedReview.enabled !== true) return false;
  const vault = config.vaults.find((candidate) => candidate.id === vaultId);
  return vault?.managedReview?.enabled === true;
}

/**
 * Whether managed review is switched on for one vault: the deployment marker
 * mode, the deployment key and that vault's key must all be set.
 */
export function isManagedReviewEnabled(
  config: ServerConfig,
  mode: string | undefined,
  vaultId: string,
): boolean {
  return mode === "1" && managedReviewKeysOn(config, vaultId);
}
