// The two doctor views about human approval, built together so the doctor command names one call.
import type { ServerConfig } from "@the-40-thieves/reliquary-tc-shared";
import { type ApprovalEvidenceView, approvalEvidenceView } from "./approval-evidence";
import { type ManagedReviewDoctorView, managedReviewDoctorView } from "./managed-review";

export interface ReviewDoctorViews {
  managedReview: ManagedReviewDoctorView;
  approvalEvidence: ApprovalEvidenceView;
}

export async function reviewDoctorViews(
  config: ServerConfig,
  busyTimeoutMs: number,
  probe: boolean | undefined,
): Promise<ReviewDoctorViews> {
  return {
    managedReview: managedReviewDoctorView(config),
    approvalEvidence: await approvalEvidenceView(config, busyTimeoutMs, probe),
  };
}
