// What the run loop asks of a client, fake or live, and what it gets back for one trial.
import type { Arm } from "./arms";
import type { TokenUsage } from "./pricing";
import type { AgentTask } from "./tasks";

export interface TrialRequest {
  task: AgentTask;
  arm: Arm;
  rep: number;
  /** The only tools this trial may see. */
  tools: readonly string[];
  model: string;
  maxTrialUsd: number;
  timeoutMs: number;
  /** A directory of this trial's own, for transcripts and scratch state. */
  trialDir: string;
}

export interface ToolCall {
  tool: string;
  isError: boolean;
  /** The proxy refused the call because the tool is outside the arm. */
  blocked?: boolean;
  /** The proxy forwarded the call and no answer came back before the trial ended. */
  unanswered?: boolean;
}

export interface TrialOutcome {
  finalText: string;
  /** Token usage per model, as the client reported it. */
  usageByModel: Record<string, TokenUsage>;
  /** The client's own cost figure, when it gives one. */
  reportedCostUsd?: number;
  /** False when the client reported no usage (timeout, unparseable output). */
  costKnown: boolean;
  /** Tool names the client was shown. */
  advertisedTools: string[];
  toolCalls: ToolCall[];
  turns: number;
  timedOut: boolean;
  exit: number | null;
}

export interface AgentClient {
  /** `fake` never leaves the process; `live` spends money. Recorded on every trial. */
  readonly kind: "fake" | "live";
  /** Live only: identifies the server configuration the trials run against. A resume must match. */
  readonly fingerprint?: string;
  runTrial(req: TrialRequest): TrialOutcome;
}
