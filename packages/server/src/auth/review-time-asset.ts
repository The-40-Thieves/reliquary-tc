import { REVIEW_DECISION_JS } from "./review-decision-asset";

// Display only. Remaining time counts down from the server's figure on the page's monotonic
// clock, so a wrong or changed device clock cannot stretch it, and the server alone decides whether a review is still open.
export const REVIEW_TIME_JS = `"use strict";
(function () {
  const deadline = document.getElementById("review-deadline");
  const local = document.getElementById("review-deadline-local");
  const remaining = document.getElementById("review-remaining");
  const notice = document.getElementById("review-time-alert");
  if (!deadline || !remaining) return;
  const at = Date.parse(deadline.getAttribute("datetime") || "");
  const left = Number(remaining.getAttribute("data-remaining-ms") || "x");
  if (!Number.isFinite(at) || !Number.isFinite(left) || left < 0) return;
  if (local) {
    try {
      const format = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "long" });
      local.textContent = " In your local time: " + format.format(at) + ".";
    } catch {}
  }
  const loaded = performance.now();
  let warned = left <= 300000 ? (left < 60000 ? 2 : 1) : 0;
  let timer;
  function show() {
    const ms = left - (performance.now() - loaded);
    const minutes = Math.floor(ms / 60000);
    remaining.textContent = ms <= 0 ? "This review has expired."
      : minutes < 1 ? "Less than 1 minute remains."
      : minutes === 1 ? "1 minute remains." : minutes + " minutes remain.";
    const stage = ms <= 0 ? 3 : ms < 60000 ? 2 : ms <= 300000 ? 1 : 0;
    if (notice && stage > warned && stage < 3)
      notice.textContent = (stage === 2 ? "Less than 1 minute remains" : "5 minutes remain") +
        " to record a decision.";
    warned = Math.max(warned, stage);
    if (ms <= 0 && timer !== undefined) clearInterval(timer);
  }
  show();
  if (left > 0) timer = setInterval(show, 1000);
})();
`;

/** The one script the decision page loads: the time display, then the decision controls. */
export const REVIEW_PAGE_JS = `${REVIEW_TIME_JS}${REVIEW_DECISION_JS}`;
