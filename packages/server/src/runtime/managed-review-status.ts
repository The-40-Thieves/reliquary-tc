import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { isManagedReviewEnabled } from "./managed-review-enabled";

export interface ManagedReviewSwitches {
  /** The deployment marker of the process that asked, not of a running server. */
  deploymentMarker: boolean;
  rootKey: boolean;
  vaults: Array<{ id: string; vaultKey: boolean; managedReview: boolean }>;
}

/** The three switches as the admission rule reads them. A report: it enables nothing. */
export function reviewSwitchReport(
  config: ServerConfig,
  mode: string | undefined,
): ManagedReviewSwitches {
  return {
    deploymentMarker: mode === "1",
    rootKey: config.managedReview.enabled === true,
    vaults: config.vaults.map((vault) => ({
      id: vault.id,
      vaultKey: vault.managedReview?.enabled === true,
      managedReview: isManagedReviewEnabled(config, mode, vault.id),
    })),
  };
}

/** One boot line where review is on for a vault; every other deployment prints nothing here. */
export function formatManagedReviewBootNotice(
  config: ServerConfig,
  mode: string | undefined,
): string | undefined {
  const state = reviewSwitchReport(config, mode);
  const on = state.vaults.filter((vault) => vault.managedReview).map((vault) => vault.id);
  if (on.length === 0) return undefined;
  const off = state.vaults.filter((vault) => !vault.managedReview).map((vault) => vault.id);
  const rest = off.length > 0 ? `; off for ${off.join(", ")}` : "";
  return `managed review: ON for ${on.join(", ")}${rest}\n`;
}
