// The fake client: a deterministic stand-in for the model, used by the dry run and by every test.
// It never leaves the process. Its numbers are synthetic and mean nothing about any retrieval arm.
import type { Arm } from "./arms";
import type { AgentClient, ToolCall, TrialOutcome, TrialRequest } from "./client";

export interface FakeProfile {
  /** Whether the fake answers this trial correctly. */
  correct: (req: TrialRequest) => boolean;
  /** Reported cost of every trial, in USD (default: none, so the computed cost is charged). */
  costUsd?: number;
  /** Called with the 1-based call number before each trial; a throw simulates a crash mid-trial. */
  onCall?: (n: number) => void;
  /** Tools the fake claims it was shown (default: exactly the request's tools). */
  advertise?: (req: TrialRequest) => string[];
  /** Tool calls the fake claims it made (default: one call to each of the request's tools). */
  calls?: (req: TrialRequest) => ToolCall[];
  /** Fields that replace the fake's outcome, to simulate a failed or timed-out client. */
  patch?: (req: TrialRequest) => Partial<TrialOutcome>;
}

/** Made-up success odds per arm for the dry run, so its tables are not all zeros or all ones. */
const DRY_RUN_ODDS: Record<Arm, number> = { control: 0.05, grep: 0.55, graph: 0.7 };

function unitHash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0) / 0x1_0000_0000;
}

export const DRY_RUN_PROFILE: FakeProfile = {
  correct: (req) => unitHash(`${req.task.id}:${req.arm}:${req.rep}`) < DRY_RUN_ODDS[req.arm],
};

function fakeAnswer(req: TrialRequest, correct: boolean): string {
  if (!correct) return "I could not determine this.\nANSWER: unknown";
  const { allOf = [], anyOf = [] } = req.task.answer;
  return `ANSWER: ${[...allOf, ...anyOf.slice(0, 1)].join(" ")}`;
}

export function makeFakeClient(
  profile: FakeProfile = DRY_RUN_PROFILE,
): AgentClient & { calls: () => number } {
  let n = 0;
  return {
    kind: "fake",
    calls: () => n,
    runTrial(req: TrialRequest): TrialOutcome {
      n += 1;
      profile.onCall?.(n);
      const toolCalls = profile.calls?.(req) ?? req.tools.map((tool) => ({ tool, isError: false }));
      return {
        finalText: fakeAnswer(req, profile.correct(req)),
        usageByModel: {
          [req.model]: {
            input: 2000 + 500 * toolCalls.length,
            output: 200,
            cacheWrite: 0,
            cacheRead: 0,
          },
        },
        reportedCostUsd: profile.costUsd,
        costKnown: true,
        advertisedTools: profile.advertise?.(req) ?? [...req.tools],
        toolCalls,
        turns: 1 + toolCalls.length,
        timedOut: false,
        exit: 0,
        ...profile.patch?.(req),
      };
    },
  };
}
