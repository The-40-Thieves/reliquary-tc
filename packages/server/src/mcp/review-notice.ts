// What a caller is told about its own managed review, carried from review admission to the
// refusal text. Information only: nothing here, and no reply to it, is an approval.
import { ReliquaryTcError } from "@the-40-thieves/reliquary-tc-shared";

/** A symbol key: no request, stored record or JSON value can carry it, and it is never serialized,
 * so the refusal a client receives keeps the same structured details. */
const NOTICE = Symbol("managedReviewNotice");
const REVIEW_PATH = "/oauth/review";
/** How this caller's earlier review of the same call ended. */
export type EarlierReview =
  | "declined"
  | "expired"
  | "invalidated"
  | "failed"
  | "completed"
  | "uncertain";
const EARLIER: ReadonlyMap<string, string> = new Map<EarlierReview, string>([
  ["declined", "The reviewer declined this change."],
  ["expired", "The earlier review of this change expired."],
  ["invalidated", "The earlier review of this change is no longer valid."],
  ["failed", "The reviewed write of this change failed before anything was written."],
]);
/** Outcomes that are the whole notice. No review is pending after one, so it never names a page,
 * and neither may say that nothing was changed. */
const SETTLED: ReadonlyMap<string, string> = new Map<EarlierReview, string>([
  ["completed", "This change was already applied after review. No new review was requested."],
  [
    "uncertain",
    "The reviewed write of this change did not record its result, so the note may or may not have " +
      "changed. No new review was requested. Read the note before sending this change again.",
  ],
]);

/** `page` is set only while this caller's own request is pending review. */
export type ReviewNotice = Readonly<{ earlier?: EarlierReview; page?: string }>;

/** The review page of an issuer: its origin and one fixed path, the same for every review. */
export function reviewPageOf(issuer: string): string | undefined {
  try {
    const { protocol, origin } = new URL(issuer);
    return protocol === "https:" || protocol === "http:" ? `${origin}${REVIEW_PATH}` : undefined;
  } catch {
    return undefined;
  }
}

function isReviewNotice(value: unknown): value is ReviewNotice {
  if (typeof value !== "object" || value === null) return false;
  const { earlier, page } = value as Record<string, unknown>;
  if (typeof earlier === "string" && SETTLED.has(earlier)) return page === undefined;
  if (earlier !== undefined && !(typeof earlier === "string" && EARLIER.has(earlier))) return false;
  if (page !== undefined && !(typeof page === "string" && reviewPageOf(page) === page))
    return false;
  return earlier !== undefined || page !== undefined;
}

/** The same refusal, carrying the notice. Anything that is not a notice leaves it untouched. */
export function withReviewNotice(refusal: unknown, notice: unknown): unknown {
  if (!(refusal instanceof ReliquaryTcError) || refusal.code !== "elicit_required") return refusal;
  if (!isReviewNotice(notice)) return refusal;
  const carried = Object.freeze({ earlier: notice.earlier, page: notice.page });
  return new ReliquaryTcError(refusal.code, refusal.message, {
    ...refusal.details,
    [NOTICE]: carried,
  });
}

function noticeOf(details: Record<string, unknown> | undefined): ReviewNotice | undefined {
  const notice: unknown = details && Reflect.get(details, NOTICE);
  return isReviewNotice(notice) ? notice : undefined;
}

function leadOf({ earlier, page }: ReviewNotice): string {
  const settled = earlier && SETTLED.get(earlier);
  if (settled) return settled;
  const requested =
    page === undefined ? "No new review was requested." : "A new review was requested.";
  const told = earlier && EARLIER.get(earlier);
  const lead = told ? `${told} ${requested}` : "This change was sent for review.";
  return `${lead} Nothing was changed.`;
}

/** The paragraph for the refusal text, or undefined when the refusal carries no notice. */
export function renderReviewNotice(
  details: Record<string, unknown> | undefined,
): string | undefined {
  const notice = noticeOf(details);
  if (notice === undefined) return undefined;
  if (notice.page === undefined) return leadOf(notice);
  return (
    `${leadOf(notice)}\nReview page: ${notice.page}\n` +
    "After the reviewer approves it there, send the identical call again, without an elicit_token. " +
    "A reply in chat is not approval. The token steps below still work as before."
  );
}

/** What a link prompt shows while this caller's request is pending review: `prompt` is absent
 * when the notice names no page, and the whole value is undefined without a notice. */
export function reviewLinkOf(
  details: Record<string, unknown> | undefined,
): { prompt?: { url: string; message: string } } | undefined {
  const notice = noticeOf(details);
  if (notice === undefined) return undefined;
  if (notice.page === undefined) return {};
  const message = `${leadOf(notice)} Open the review page to approve or decline it. Answering this prompt is not approval.`;
  return { prompt: { url: notice.page, message } };
}
