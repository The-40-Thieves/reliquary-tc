import { visibleText } from "./review-inert-text";
import { type LineChange, lineChanges } from "./review-line-changes";

// Changes beyond this many are counted, not printed, so the aid stays readable.
const MAX_LISTED = 50;

const AID =
  "<p>A reading aid, compared line by line. A decision covers the two complete versions that follow, not this list.</p>";

function range(start: number, end: number): string {
  return end - start === 1 ? `line ${start + 1}` : `lines ${start + 1} to ${end}`;
}

function side(title: string, verb: string, lines: string[], start: number, end: number): string {
  if (start === end) {
    const where = start === 0 ? "at the start" : `after line ${start}`;
    return `<p>${title}: no lines ${verb} (${where}).</p>`;
  }
  return `<p>${title}, ${range(start, end)} (${verb}):</p>
<pre dir="ltr">${visibleText(lines.slice(start, end).join(""))}</pre>`;
}

function links(n: number, listed: number): string {
  return [
    n > 1 && `<a href="#change-${n - 1}">Previous change</a>`,
    n < listed && `<a href="#change-${n + 1}">Next change</a>`,
    '<a href="#changes">Change list</a>',
  ]
    .filter(Boolean)
    .join(" ");
}

function summary(change: LineChange): string {
  const before =
    change.beforeStart === change.beforeEnd
      ? "nothing removed"
      : `current ${range(change.beforeStart, change.beforeEnd)}`;
  const after =
    change.afterStart === change.afterEnd
      ? "nothing added"
      : `proposed ${range(change.afterStart, change.afterEnd)}`;
  return `${before}; ${after}`;
}

/** The "Changes" section: a numbered list of line changes, each with its own link target. */
export function renderChangeList(beforeText: string, afterText: string): string {
  const { before, after, changes } = lineChanges(beforeText, afterText);
  const open = '<section><h2 id="changes">Changes</h2>';
  if (!changes)
    return `${open}<p>The two versions differ too extensively to list line by line. Read both complete versions.</p></section>`;
  if (!changes.length) return `${open}<p>No line differs between the two versions.</p></section>`;
  const listed = changes.slice(0, MAX_LISTED);
  const total = changes.length;
  const items = listed.map(
    (change, i) => `<li><a href="#change-${i + 1}">Change ${i + 1}</a>: ${summary(change)}</li>`,
  );
  const blocks = listed.map(
    (change, i) => `<div class="change"><h3 id="change-${i + 1}">Change ${i + 1} of ${total}</h3>
${side("Current note", "removed", before, change.beforeStart, change.beforeEnd)}
${side("Proposed replacement", "added", after, change.afterStart, change.afterEnd)}
<p class="steps">${links(i + 1, listed.length)}</p></div>`,
  );
  const rest = total - listed.length;
  const more = rest
    ? `<p>${rest} further ${rest === 1 ? "change is" : "changes are"} not listed. Read both complete versions.</p>`
    : "";
  return `${open}${AID}<ol>${items.join("")}</ol>${more}${blocks.join("")}</section>`;
}
