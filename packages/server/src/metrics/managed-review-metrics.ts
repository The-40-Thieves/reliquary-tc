// Managed review counters and gauges. Split out of registry.ts, which sits at biome's per-file
// line cap; MetricsRecorder owns one instance. Operator exposition only: get_metrics never reads
// the recorder. Every label is a closed category, never a vault, path, account, client or id.
import { Counter, Gauge, type Registry } from "@prometheus-io/client";
import type { ReviewAuditEvent } from "../auth/review-audit";

export type ReviewInvalidationCause =
  | "startup_recovery"
  | "service_close"
  | "vault_write"
  | "sweep"
  | "request";
export type ReviewAdmissionOutcome =
  | "created"
  | "coalesced"
  | "not_admitted"
  | "not_eligible"
  | "budget";
export type ReviewLinkPromptOutcome = "sent" | "withheld";

type OpenState = "undecided" | "approved" | "executing";
const OPEN_STATE = new Map<ReviewAuditEvent, OpenState>([
  ["requested", "undecided"],
  ["approved", "approved"],
  ["execution_started", "executing"],
]);

export class ManagedReviewMetrics {
  private readonly events: Counter<string>;
  private readonly invalidations: Counter<string>;
  private readonly admissions: Counter<string>;
  private readonly linkPrompts: Counter<string>;
  /** Held so the two collected gauges are owned by this object, not built and dropped. */
  readonly openReviews: Gauge<string>;
  readonly serviceState: Gauge<string>;
  private readonly open = new Map<OpenState, number>([
    ["undecided", 0],
    ["approved", 0],
    ["executing", 0],
  ]);
  private serviceOpen: (() => boolean) | undefined;

  constructor(registers: Registry[]) {
    this.events = new Counter({
      name: "reliquary_tc_managed_review_events_total",
      help: "Managed review audit events committed, by event (requested, approved, declined, cancelled, expired, invalidated, execution_started, execution_completed, execution_failed, execution_uncertain). No series until the review service is switched on. execution_uncertain means a write whose outcome was not recorded: read the review audit.",
      labelNames: ["event"],
      registers,
    });
    this.invalidations = new Counter({
      name: "reliquary_tc_managed_review_invalidations_total",
      help: "Managed reviews invalidated, by cause: startup_recovery (left open by the previous process), service_close (shutdown or a closed review service), vault_write (the note or vault changed underneath), sweep (the periodic recheck found authority gone), request (found while serving a request).",
      labelNames: ["cause"],
      registers,
    });
    this.admissions = new Counter({
      name: "reliquary_tc_managed_review_admissions_total",
      help: "Refused write_note calls offered to managed review, by outcome: created (a new review), coalesced (the identical review was already outstanding), not_admitted (the store refused: bounds, decline cooldown, or no longer current), not_eligible (no review could be prepared for this caller and note), budget (the caller's preparation budget was spent).",
      labelNames: ["outcome"],
      registers,
    });
    this.linkPrompts = new Counter({
      name: "reliquary_tc_managed_review_link_prompts_total",
      help: "Review link prompts, by outcome: sent (the client was shown the review page link), withheld (the client had already answered one, or no page could be named, so it got the text refusal).",
      labelNames: ["outcome"],
      registers,
    });
    // Arrow functions: `this` inside collect() is the gauge.
    const service = (): boolean | undefined => this.serviceOpen?.();
    const open = this.open;
    this.openReviews = new Gauge({
      name: "reliquary_tc_managed_review_open",
      help: "Managed reviews not yet ended in this process, by state: undecided (waiting for the reviewer), approved (waiting for the caller to resend), executing (the write is running). No samples unless the review service was started.",
      labelNames: ["state"],
      registers,
      collect() {
        this.reset();
        if (service() === undefined) return;
        for (const [state, count] of open) this.set({ state }, count);
      },
    });
    // Labelled, so the family has no sample at all until a service is bound.
    this.serviceState = new Gauge({
      name: "reliquary_tc_managed_review_service_state",
      help: "The managed review service's state (open, closed): 1 on the current one, 0 on the other. open accepts and decides reviews; closed (shutdown, lost write ownership, or an unavailable audit log) does not reopen without a restart. No samples unless the review service was started.",
      labelNames: ["state"],
      registers,
      collect() {
        this.reset();
        const isOpen = service();
        if (isOpen === undefined) return;
        this.set({ state: "open" }, isOpen ? 1 : 0);
        this.set({ state: "closed" }, isOpen ? 0 : 1);
      },
    });
  }

  /** One committed audit event and the event it followed. `cause` is read only for `invalidated`. */
  auditEvent(
    event: ReviewAuditEvent,
    previous: ReviewAuditEvent | undefined,
    cause: ReviewInvalidationCause,
  ): void {
    this.events.inc({ event });
    if (event === "invalidated") this.invalidations.inc({ cause });
    const left = previous && OPEN_STATE.get(previous);
    if (left) this.open.set(left, Math.max(0, (this.open.get(left) ?? 0) - 1));
    const entered = OPEN_STATE.get(event);
    if (entered) this.open.set(entered, (this.open.get(entered) ?? 0) + 1);
  }

  admission(outcome: ReviewAdmissionOutcome): void {
    this.admissions.inc({ outcome });
  }

  linkPrompt(outcome: ReviewLinkPromptOutcome): void {
    this.linkPrompts.inc({ outcome });
  }

  /** Point the two gauges at the started review service. Unbound, they have no samples. */
  bindService(isOpen: () => boolean): void {
    this.serviceOpen = isOpen;
  }
}
