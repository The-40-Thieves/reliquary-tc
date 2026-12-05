import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { WEBHOOK_SECRET_VARIABLE } from "../git-sync/webhook-secret";

/**
 * A configuration precondition for the dedicated deployment template, not an
 * ownership attestation or a browser-review enablement switch.
 */
export function assertManagedReviewConfig(config: ServerConfig, mode: string | undefined): void {
  if (mode === undefined || mode === "") return;
  const refuse = (field: string): never => {
    throw new Error(`managed review deployment: incompatible ${field}`);
  };
  if (mode !== "1") refuse("deployment mode");
  if (config.securityProfile !== "hardened") refuse("securityProfile");
  const vault = config.vaults[0];
  if (config.vaults.length !== 1 || vault?.path !== "/data/vault") refuse("vaults");
  if (config.cacheDir !== "/data/cache") refuse("cacheDir");
  if (
    config.auth.mode !== "jwt" ||
    config.auth.as?.enabled !== true ||
    !config.auth.as.issuer?.startsWith("https://") ||
    config.auth.resource !== `${config.auth.as.issuer}/mcp`
  )
    refuse("auth");
  if (!config.auth.requireJti) refuse("auth.requireJti");
  if (!config.transports.http.enabled || config.transports.stdio) refuse("transports");
  if (vault?.mode !== "headless" || vault.restApiUrl !== undefined || vault.commands?.enabled)
    refuse("vault bridge or commands");
  if (config.uri.allowOsLaunch) refuse("uri.allowOsLaunch");
  if (config.plur?.command !== undefined) refuse("plur.command");
  if (process.env[WEBHOOK_SECRET_VARIABLE]) refuse("Git-sync webhook");
  if (config.experiential.captureContent) refuse("experiential.captureContent");
  if (config.sessions.traceContent) refuse("sessions.traceContent");
  if (config.sessions.autoOpen) refuse("sessions.autoOpen");
  if (config.maintenance.wikiPages.enabled) refuse("maintenance.wikiPages");
  if (
    config.embeddings.provider === "module" ||
    config.reranker?.provider === "module" ||
    config.reranker?.localModulePath !== undefined
  )
    refuse("custom provider module");
  for (const name of ["add_vault", "session_rerun"]) {
    if (!config.toolVisibility?.disabled.includes(name))
      refuse(`toolVisibility.disabled (${name})`);
  }
}
