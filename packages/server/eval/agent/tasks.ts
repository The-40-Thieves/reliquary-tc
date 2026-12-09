// Tasks for the agent eval: a question about the vault and a deterministic check of the answer.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";

const TaskSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  question: z.string().min(1),
  /** Every `allOf` string must appear in the answer, and one `anyOf` string when any is given. */
  answer: z
    .object({
      allOf: z.array(z.string().min(1)).optional(),
      anyOf: z.array(z.string().min(1)).optional(),
    })
    .refine((a) => (a.allOf?.length ?? 0) + (a.anyOf?.length ?? 0) > 0, "answer is empty"),
  /** Vault paths that hold the answer. For audit only; never shown to the agent. */
  sources: z.array(z.string()).optional(),
});
export type AgentTask = z.infer<typeof TaskSchema>;

const norm = (s: string): string => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** The same prompt in every arm, so the arms differ only in the tools they are given. */
export function buildPrompt(task: AgentTask): string {
  return [
    'Answer the question below about the notes vault named "main".',
    "Use the tools you have been given, if you have any. Do not guess: if you cannot determine the",
    "answer, say so.",
    "End your reply with one line that starts with `ANSWER:` and gives your answer, or `ANSWER: unknown`.",
    "",
    `Question: ${task.question}`,
  ].join("\n");
}

/** Text after the last `ANSWER:` marker, or the whole reply when the marker is missing. */
function answerLine(finalText: string): string {
  const i = finalText.toUpperCase().lastIndexOf("ANSWER:");
  return i < 0 ? finalText : finalText.slice(i + "ANSWER:".length);
}

const NEGATORS = ["not", "no", "never"];
/** A letter that has a case, or an ASCII digit. A script without case (Chinese, Japanese, Thai)
 *  writes no space between words, so no boundary can be read from it: there a phrase still matches
 *  anywhere, which is the lenient side. */
const isWordChar = (c: string): boolean =>
  c !== "" && (c.toLowerCase() !== c.toUpperCase() || (c >= "0" && c <= "9"));

/** Whether `text` ends in a negation, so the phrase that follows it is being denied, not given. */
function endsNegated(text: string): boolean {
  const before = text.trimEnd();
  if (before.endsWith("n't") || before.endsWith("n\u2019t")) return true;
  return NEGATORS.some(
    (w) => before.endsWith(w) && !isWordChar(before.charAt(before.length - w.length - 1)),
  );
}

/** Whether the occurrence of `want` at `at` stands on its own: where the phrase starts or ends in
 *  a letter or digit, the character beyond that edge is not one ("red" is not in "hundred"). */
function standsAlone(got: string, want: string, at: number): boolean {
  const end = at + want.length;
  const joinsBefore = isWordChar(want.charAt(0)) && isWordChar(got.charAt(at - 1));
  const joinsAfter = isWordChar(want.charAt(want.length - 1)) && isWordChar(got.charAt(end));
  return !joinsBefore && !joinsAfter;
}

/** Whether `want` occurs in `text` at least once as a whole word. */
function occursAlone(text: string, want: string): boolean {
  if (want === "") return false;
  for (let at = text.indexOf(want); at >= 0; at = text.indexOf(want, at + 1))
    if (standsAlone(text, want, at)) return true;
  return false;
}

/** Whether `got` gives `phrase` at least once as a whole word, without a negation directly before
 *  it. A narrow check: "not teal" does not give "teal", "teal, not blue" does. It reads no further. */
function affirms(got: string, phrase: string): boolean {
  const want = norm(phrase);
  if (want === "") return true;
  for (let at = got.indexOf(want); at >= 0; at = got.indexOf(want, at + 1))
    if (standsAlone(got, want, at) && !endsNegated(got.slice(0, at))) return true;
  return false;
}

export function checkAnswer(task: AgentTask, finalText: string): { pass: boolean; detail: string } {
  const got = norm(answerLine(finalText));
  if (got === "") return { pass: false, detail: "no answer" };
  const missing = (task.answer.allOf ?? []).filter((s) => !affirms(got, s));
  if (missing.length > 0) return { pass: false, detail: `missing: ${missing.join(" | ")}` };
  const any = task.answer.anyOf ?? [];
  if (any.length > 0 && !any.some((s) => affirms(got, s)))
    return { pass: false, detail: "none of the accepted alternatives" };
  return { pass: true, detail: "ok" };
}

/** Accepted answer strings that the question itself contains: such a task needs no retrieval. */
export function promptLeaks(task: AgentTask): string[] {
  const q = norm(task.question);
  return [...(task.answer.allOf ?? []), ...(task.answer.anyOf ?? [])].filter((s) =>
    occursAlone(q, norm(s)),
  );
}

export function parseTasks(raw: unknown, minTasks: number): AgentTask[] {
  const tasks = z.array(TaskSchema).parse(raw);
  if (tasks.length < minTasks)
    throw new Error(`the task set has ${tasks.length} tasks; this run needs at least ${minTasks}`);
  const ids = new Set(tasks.map((t) => t.id));
  if (ids.size !== tasks.length) throw new Error("task ids are not unique");
  for (const t of tasks) {
    const leaks = promptLeaks(t);
    if (leaks.length > 0)
      throw new Error(`task ${t.id}: the question contains its own answer (${leaks.join(", ")})`);
  }
  return tasks;
}

export function loadTasks(path: string, minTasks: number): AgentTask[] {
  return parseTasks(JSON.parse(readFileSync(path, "utf8")), minTasks);
}

/** Identifies the task set a run directory was started with. */
export function tasksDigest(tasks: readonly AgentTask[]): string {
  return createHash("sha256").update(JSON.stringify(tasks)).digest("hex");
}
