// The review link prompt: a URL-mode prompt that points a caller at the review page while its own
// write_note is pending review. It is information only. Nothing a client answers to it is read as
// approval or as a native confirmation; approval exists only in the review store.
import {
  type CallToolResult,
  CLIENT_CAPABILITIES_META_KEY,
  inputRequired,
} from "@modelcontextprotocol/server";
import type { ErrorJSON } from "@the-40-thieves/reliquary-tc-shared";
import type { ManagedReviewMetrics } from "../metrics/managed-review-metrics";
import type { ApprovalUnavailable } from "./elicit-command";
import {
  type resolveElicitConfirmation,
  reviewDeliveryContext,
  withRoundOutcome,
} from "./elicit-form";
import { errorToCallToolResult } from "./error-rendering";
import type { CallerContext } from "./registry";
import { reviewLinkOf } from "./review-notice";

/** The prompt's own input key. The native form's key is `confirm`; neither is read as the other. */
const REVIEW_LINK_KEY = "review_link";

type Confirmation = ReturnType<typeof resolveElicitConfirmation>;
type McpRequest = Parameters<typeof resolveElicitConfirmation>[0] & { envelope?: unknown };

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined;

/** URL prompts declared in this request's own envelope: not the handshake, not the tool input. */
function declaresUrlPrompt(envelope: unknown): boolean {
  const meta = record(envelope);
  const declared = record(meta && Reflect.get(meta, CLIENT_CAPABILITIES_META_KEY));
  return record(record(declared?.elicitation)?.url) !== undefined;
}

/**
 * One request's confirmation, plus what the request says about the link prompt. A request that
 * carries only an answer under the link key, and no native state, is as fresh for review as one
 * that carries nothing. The answer itself is never read: its presence only stops a second prompt.
 */
export function withReviewLink(confirmation: Confirmation, mcpReq: McpRequest, modern: boolean) {
  const answers = Object.keys(mcpReq.inputResponses ?? {});
  const answered = answers.includes(REVIEW_LINK_KEY);
  const onlyLinkAnswer = answered && answers.length === 1 && mcpReq.requestState?.() === undefined;
  return {
    ...confirmation,
    freshForReview: confirmation.freshForReview || onlyLinkAnswer,
    reviewLink: { declared: modern && declaresUrlPrompt(mcpReq.envelope), answered },
  };
}

type LinkConfirmation = ReturnType<typeof withReviewLink>;

/** Private review metadata for one dispatch: the delivery decision as before, and whether this
 * client can be shown a link prompt, under the same freshness conditions. */
export function reviewRequestContext(
  ctx: CallerContext,
  tool: string,
  unavailable: ApprovalUnavailable | undefined,
  confirmation: LinkConfirmation | false | undefined,
): CallerContext {
  const fresh = confirmation !== false && confirmation?.freshForReview === true;
  const eligible =
    fresh &&
    confirmation.reviewLink.declared &&
    reviewDeliveryContext(ctx, tool, "form_not_declared", fresh).reviewDeliveryUnavailable !==
      undefined;
  return {
    ...reviewDeliveryContext(ctx, tool, unavailable, fresh),
    reviewLinkPrompt: eligible ? true : undefined,
  };
}

/**
 * The answer to a refused write_note whose refusal carries this caller's review notice, for a
 * client that can be shown a link prompt. Undefined leaves the native path exactly as it was.
 * The prompt goes out once: a request that already answers it, or a notice with no page, gets the
 * text refusal. The native form is never sent alongside either.
 */
export function reviewLinkResult(
  error: ErrorJSON,
  ctx: CallerContext,
  confirmation: LinkConfirmation | undefined,
  unavailable: ApprovalUnavailable | undefined,
  observe?: ManagedReviewMetrics["linkPrompt"],
) {
  if (error.code !== "elicit_required" || ctx.reviewLinkPrompt !== true) return undefined;
  const link = reviewLinkOf(error.details);
  if (link === undefined) return undefined;
  const sent = link.prompt !== undefined && confirmation?.reviewLink.answered === false;
  try {
    observe?.(sent ? "sent" : "withheld");
  } catch {
    // Observation only: the answer below is the same either way.
  }
  if (link.prompt === undefined || confirmation?.reviewLink.answered !== false)
    return errorToCallToolResult(withRoundOutcome(error, undefined, unavailable));
  return inputRequired({
    inputRequests: { [REVIEW_LINK_KEY]: inputRequired.elicitUrl(link.prompt) },
  }) as unknown as CallToolResult;
}
