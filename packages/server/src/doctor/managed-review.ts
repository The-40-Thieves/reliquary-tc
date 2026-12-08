import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { assertManagedReviewConfig } from "../runtime/managed-review-config";
import {
  type ManagedReviewSwitches,
  managedReviewSwitches,
  managedReviewTemplateWarnings,
} from "../runtime/managed-review-diagnostics";
import type { Check, CheckResult } from "./types";

export interface ManagedReviewDoctorView {
  switches: ManagedReviewSwitches;
  /** Why marked startup would refuse this config. Names a config field, never a value. */
  startupRefusal?: string;
  templateWarnings: string[];
}

/** Read from config and the marker in doctor's own environment. Opens no store. */
export function managedReviewDoctorView(
  config: ServerConfig,
  mode: string | undefined = process.env.RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT,
): ManagedReviewDoctorView {
  const switches = managedReviewSwitches(config, mode);
  if (switches.state === "off") return { switches, templateWarnings: [] };
  let startupRefusal: string | undefined;
  try {
    assertManagedReviewConfig(config, "1");
  } catch (error) {
    startupRefusal = (error as Error).message;
  }
  return {
    switches,
    ...(startupRefusal !== undefined ? { startupRefusal } : {}),
    templateWarnings: managedReviewTemplateWarnings(config),
  };
}

const REMEDIATION =
  "Managed review needs all three: RELIQUARY_TC_MANAGED_REVIEW_DEPLOYMENT=1 in the service environment, managedReview.enabled at the config root, and managedReview.enabled on the vault. See deploy/managed-review.md.";

/** managedReview.config: the three switches and the deployment template settings. */
export function managedReviewCheck(view: ManagedReviewDoctorView): Check {
  return {
    id: "managedReview.config",
    category: "config",
    run: (): CheckResult => {
      const { switches } = view;
      if (switches.state === "off")
        return { status: "ok", summary: "managed review: off (default), no switch is set" };
      const enrolled = switches.vaults.filter((vault) => vault.key).map((vault) => vault.id);
      const details = {
        marker: switches.marker,
        rootKey: String(switches.deploymentKey),
        vaultKeys: enrolled.length > 0 ? enrolled : "none",
      };
      const marked = switches.marker === "set";
      const issues = switches.missing.map((name) => `missing ${name}`);
      if (view.startupRefusal !== undefined)
        issues.push(`the marked service refuses this configuration: ${view.startupRefusal}`);
      issues.push(...view.templateWarnings);
      const notes = marked
        ? []
        : ["The marker is read from this command's own environment, not the running service's."];
      const on = switches.state === "on";
      const summary = on
        ? `managed review: on for vault ${enrolled.join(", ")}`
        : "managed review: off, the three switches are only partly set";
      const status = marked && view.startupRefusal !== undefined ? "fail" : "warning";
      if (issues.length === 0) return { status: "ok", summary, details };
      return { status, summary, details, issues, notes, remediation: REMEDIATION };
    },
  };
}
