// The attribution fields of the frontmatter stamp (`provenance.stamp.attribution`), and how a
// stamp is read back. Each field's name says how far to trust it:
//
//   authored_by             the principal a bearer token PROVED. Absent when nothing was proved.
//   authored_by_unverified  the caller label the server saw but nobody proved (stdio's `stdio`).
//   source_model_claimed    the model the client says it is. The server never verifies a model.
//
// The two authored_by fields never appear together, and no model is ever written under a name that
// reads as fact. All three live inside the one reserved stamp key, so they cannot collide with a
// key a person uses in their own frontmatter.
import { createHash } from "node:crypto";
import type { CallerContext } from "../mcp/registry/types";
import { verifiedPrincipalOf } from "./recorder";

// Control characters, plus the Unicode line/paragraph separators some renderers break lines on.
const isControl = (c: number): boolean =>
  c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;

/** `v` with each run of control characters replaced by one space. */
function withoutControls(v: string): string {
  let out = "";
  let inRun = false;
  for (const ch of v) {
    const control = isControl(ch.codePointAt(0) ?? 0);
    if (!control) out += ch;
    else if (!inRun) out += " ";
    inRun = control;
  }
  return out;
}

/** One line, no control characters, bounded: a client-supplied value must not be able to end its
 *  own line and start another (`model: "x\nSigned-off-by: ..."`). Undefined when nothing usable is
 *  left. */
export function oneLine(v: string | undefined, max = 200): string | undefined {
  if (v === undefined) return undefined;
  const t = withoutControls(v).trim();
  return t.length > 0 ? t.slice(0, max) : undefined;
}

/**
 * The form of a verified principal that is stamped as `authored_by` and compared by the one-author
 * guard. A principal that fits one line unchanged is itself. One that `oneLine` would shorten or
 * alter keeps a readable prefix and gains a digest of the whole value, so two principals that differ
 * only past the cut never compare equal.
 */
export function authorIdentity(principal: string | undefined): string | undefined {
  if (principal === undefined || principal.length === 0) return undefined;
  const shown = oneLine(principal);
  if (shown === principal) return shown;
  const digest = createHash("sha256").update(principal).digest("hex").slice(0, 32);
  return `${oneLine(principal, 120) ?? ""} sha256:${digest}`.trim();
}

/** The caller facts the attribution fields read. */
export type AttributionCaller = Pick<
  CallerContext,
  "caller" | "authVerified" | "claimedProvenance"
>;

export function attributionFields(ctx: AttributionCaller): Record<string, string> {
  const verified = authorIdentity(verifiedPrincipalOf(ctx));
  const label = verified === undefined ? oneLine(ctx.caller ?? undefined) : undefined;
  const model = oneLine(ctx.claimedProvenance?.model);
  return {
    ...(verified !== undefined ? { authored_by: verified } : {}),
    ...(label !== undefined ? { authored_by_unverified: label } : {}),
    ...(model !== undefined ? { source_model_claimed: model } : {}),
  };
}

const nonEmpty = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

/**
 * The verified principal a stamp names as the note's author, or undefined when it names none: no
 * stamp, a stamp for a caller nobody proved, or a value that is not a stamp object. A stamp written
 * before the attribution fields existed carries the same fact as `principal`, which is the verified
 * principal or the word `unverified`.
 */
export function stampedAuthor(stamp: unknown): string | undefined {
  if (typeof stamp !== "object" || stamp === null || Array.isArray(stamp)) return undefined;
  const s = stamp as Record<string, unknown>;
  const legacy = nonEmpty(s.principal);
  return nonEmpty(s.authored_by) ?? (legacy === "unverified" ? undefined : legacy);
}
