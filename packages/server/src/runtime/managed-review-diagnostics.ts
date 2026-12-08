import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { isHostAllowed } from "../transports/host-guard";

/** The reserved documentation address the example config ships. Never a real proxy. */
const TEMPLATE_PROXY_PLACEHOLDER = "192.0.2.1";

const MARKER = "the deployment marker RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT=1";
const ROOT_KEY = "the root key managedReview.enabled";
const VAULT_KEY = "a vault key vaults[].managedReview.enabled";

export interface ManagedReviewSwitches {
  marker: "unset" | "set" | "invalid";
  deploymentKey: boolean;
  vaults: { id: string; key: boolean }[];
  /** `partial`: at least one switch is set and at least one is missing, so review stays off. */
  state: "off" | "partial" | "on";
  missing: string[];
}

/** Which of the three switches are set. Reads only; `isManagedReviewEnabled` still decides. */
export function managedReviewSwitches(
  config: ServerConfig,
  mode: string | undefined,
): ManagedReviewSwitches {
  const marker = mode === undefined || mode === "" ? "unset" : mode === "1" ? "set" : "invalid";
  const deploymentKey = config.managedReview.enabled === true;
  const vaults = config.vaults.map((vault) => ({
    id: vault.id,
    key: vault.managedReview?.enabled === true,
  }));
  const anyVault = vaults.some((vault) => vault.key);
  const missing: string[] = [];
  if (marker !== "unset" || deploymentKey || anyVault) {
    if (marker !== "set") missing.push(MARKER);
    if (!deploymentKey) missing.push(ROOT_KEY);
    if (!anyVault) missing.push(VAULT_KEY);
  }
  const off = marker === "unset" && !deploymentKey && !anyVault;
  const state = off ? "off" : missing.length > 0 ? "partial" : "on";
  return { marker, deploymentKey, vaults, state, missing };
}

function issuerHostAllowed(config: ServerConfig): boolean {
  const http = config.transports.http;
  if (http.enableDnsRebindingProtection === false) return true;
  try {
    return isHostAllowed(new URL(config.auth.as?.issuer ?? "").host, http.allowedHosts);
  } catch {
    return true;
  }
}

/**
 * Settings the marked deployment accepts but that leave it weaker or unreachable.
 * They name config keys only, never a configured value.
 */
export function managedReviewTemplateWarnings(config: ServerConfig): string[] {
  const warnings: string[] = [];
  if (!issuerHostAllowed(config))
    warnings.push(
      "transports.http.allowedHosts does not include the issuer host, so requests for the review pages and the MCP endpoint under that name are refused",
    );
  const proxies = config.transports.http.trustedProxies;
  if (proxies.every((entry) => entry === TEMPLATE_PROXY_PLACEHOLDER))
    warnings.push(
      "transports.http.trustedProxies names no reverse proxy (it is empty or still the template placeholder), so every browser and client behind the proxy shares one per-source request budget",
    );
  if (!config.writes.requireCas)
    warnings.push(
      "writes.requireCas is off, so an overwrite need not name the hash of the note it replaces (recommended on; the hardened profile sets it unless the config turns it off)",
    );
  return warnings;
}

/** One line per finding. Empty for a deployment that sets none of the three switches. */
export function managedReviewStartupWarnings(
  config: ServerConfig,
  mode: string | undefined,
): string[] {
  const switches = managedReviewSwitches(config, mode);
  const lines: string[] = [];
  if (switches.state === "partial")
    lines.push(`managed review is off: missing ${switches.missing.join(" and ")}`);
  if (switches.marker === "set")
    for (const warning of managedReviewTemplateWarnings(config))
      lines.push(`managed review deployment: ${warning}`);
  return lines;
}

/** Print the startup diagnostics. They change nothing about what the service does. */
export function warnManagedReviewConfig(
  config: ServerConfig,
  mode: string | undefined,
  write = (line: string): void => {
    process.stderr.write(line);
  },
): void {
  for (const line of managedReviewStartupWarnings(config, mode)) write(`reliquary-tc: ${line}\n`);
}
