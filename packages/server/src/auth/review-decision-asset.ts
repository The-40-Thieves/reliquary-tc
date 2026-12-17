// Embedded like the existing passkey asset for compiled server builds.
// No automatic ceremony or fallback: the server still verifies every decision.
export const REVIEW_DECISION_JS = `"use strict";
(function () {
  const panel = document.getElementById("review-decision");
  const approve = document.getElementById("review-approve");
  const decline = document.getElementById("review-decline");
  const status = document.getElementById("review-status");
  if (!panel || !approve || !decline || !status) return;
  const say = (text) => { status.textContent = text; };
  const disable = (value) => { approve.disabled = value; decline.disabled = value; };
  if (!window.isSecureContext || location.protocol !== "https:" ||
      typeof PublicKeyCredential === "undefined" ||
      typeof PublicKeyCredential.parseRequestOptionsFromJSON !== "function" ||
      !navigator.credentials || typeof navigator.credentials.get !== "function") {
    say("Passkey verification is unavailable in this browser. No decision has been recorded.");
    return;
  }
  const review = panel.getAttribute("data-review");
  const expires = Number(panel.getAttribute("data-expires"));
  // A page may route its decision elsewhere under /oauth/review (held board writes do).
  const endpoint = panel.getAttribute("data-endpoint") || "/oauth/review";
  if (!/^\\/oauth\\/review(\\/[a-z]+)?$/.test(endpoint)) {
    say("This review is unavailable or expired.");
    return;
  }
  if (!review || !Number.isFinite(expires) || expires <= Date.now()) {
    say("This review is unavailable or expired.");
    return;
  }
  let started = false;
  let finished = false;
  let submitted = false;
  const controller = new AbortController();
  const timer = setTimeout(function () {
    if (finished) return;
    started = true;
    disable(true);
    controller.abort();
    say(submitted ? "Decision status is unknown. Check with the requester." : "Review expired. Decision not recorded.");
  }, expires - Date.now());
  window.addEventListener("pagehide", function () {
    started = true;
    disable(true);
    controller.abort();
    clearTimeout(timer);
  });
  window.addEventListener("pageshow", function (event) {
    if (event.persisted && !finished) say("Review page is no longer current. Open a fresh review.");
  });
  async function post(choice, stage, body) {
    const csrf = panel.getAttribute("data-" + choice + "-" + stage);
    if (!csrf || controller.signal.aborted || Date.now() >= expires) throw new Error("unavailable");
    const result = await fetch(endpoint + "/" + choice + "/" + stage, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: { "content-type": "application/json", "x-review-csrf": csrf, "x-review-handle": review },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!result.ok) throw new Error("unavailable");
    return result.json();
  }
  async function choose(choice, event) {
    if (!event.isTrusted || started || Date.now() >= expires) return;
    started = true;
    disable(true);
    say("Verify your " + (choice === "approve" ? "approval" : "decline") + " with your passkey.");
    try {
      const options = await post(choice, "options", {});
      if (options.userVerification !== "required" || controller.signal.aborted || Date.now() >= expires)
        throw new Error("unavailable");
      const credential = await navigator.credentials.get({
        publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
        mediation: "required",
        signal: controller.signal
      });
      if (!credential || typeof credential.toJSON !== "function" || controller.signal.aborted || Date.now() >= expires)
        throw new Error("unavailable");
      const response = credential.toJSON();
      submitted = true;
      const result = await post(choice, "finish", { response: response });
      if (result.state !== (choice === "approve" ? "approved" : "declined")) throw new Error("unavailable");
      finished = true;
      say(panel.getAttribute("data-" + choice + "-recorded") || (choice === "approve"
        ? "Approval recorded. The requesting client must still complete the operation. The note has not been written by this page."
        : "Decline recorded. This review cannot authorize a write."));
    } catch {
      say(submitted
        ? "Decision status is unknown. Check with the requester before trying again."
        : "Decision not recorded. To try again, open the review again from Pending reviews.");
    } finally {
      clearTimeout(timer);
    }
  }
  approve.addEventListener("click", (event) => choose("approve", event));
  decline.addEventListener("click", (event) => choose("decline", event));
  disable(false);
  say("Choose approval or decline after reviewing both versions.");
})();
`;
