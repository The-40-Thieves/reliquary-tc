# Agent eval harness (`eval/agent/`)

Does a better retriever make an agent answer more tasks, in fewer tool calls? The retrieval eval scores
ranked lists. This harness scores the outcome: a headless agent gets a question about a vault, answers
it with the tools of one arm, and a deterministic checker reads the answer.

**Status: the harness is built and tested against a fake client. No paid run has been made, and the
live path has never executed against a real model.** There are no results yet.

## Arms

| arm | tools the agent is shown | what it stands for |
| --- | --- | --- |
| `control` | none | the model's own knowledge; the leakage check reads this arm |
| `grep` | `search_text`, `search_regex` | plain text search |
| `graph` | `vault_graph_search` | the hybrid retriever (dense seeds plus graph expansion) |

`arms.ts` is the only place a tool list is written. On a live run the server runs behind the
write-ergonomics tap proxy with `TAP_ALLOW` set to the arm's list: the proxy removes every other tool
from `tools/list`, refuses a call to any other tool without forwarding it, and answers resource and
prompt listings as empty (vault notes are also MCP resources). The client gets no built-in tool. The
run loop compares the tool names the client was actually shown with the arm's list after every trial
and aborts the run on a difference.

`sharedTools` in the run config adds tools to both retrieval arms (never to control). It is empty by
default, so neither arm has `read_note`: `grep` sees snippets and matches, `graph` sees chunk text.

## Dry run (free, no network)

```bash
cd packages/server
bun eval/agent/run.ts --config <run-config.json> --tasks <tasks.json> --run-dir <dir>
```

Without `--live` the client is `fake-client.ts`: it never leaves the process, and its answers are made
up from a hash. The dry run checks that the config and the task file load, prints the plan and the
maximum cost, and writes the same files as a paid run, each marked `DRY RUN`. A run directory started
by the fake client cannot be resumed by the live one.

## The paid run (owner only)

It needs **both** `--live` and `ANTHROPIC_API_KEY` in the environment. With `--live` and no key it
refuses to start; without `--live` a key changes nothing. The key is only tested for presence and is
never printed or written.

Before it:

1. Linux or macOS, with the `claude` CLI on `PATH` (`eval/write-ergonomics/clients.ts` drives it).
2. `bun run build` in `packages/server` (the trials run `dist/cli.js`).
3. A server config whose vault is the public evergreen corpus, already indexed, with the embedding
   provider it was indexed with reachable (the `graph` arm embeds each query). The config is loaded
   by the server's own loader before the first trial, so an invalid config or one with no usable
   `cacheDir` stops the run there, and the source cache directory is the one the server would use (a
   relative `cacheDir` is under the home directory; `RELIQUARY_TC_CACHE_DIR`, when set, wins). Each
   trial copies that directory into its own, runs its server with `RELIQUARY_TC_CACHE_DIR` pinned to
   the copy, and deletes the copy afterwards; the source is not written.
4. A task file with at least `minTasks` (30) tasks, each with a checkable answer. **This file does not
   exist yet.** `tasks.example.json` shows the format only; its tasks are fictional.
5. A run config. Copy `run-config.example.json`, set `model` to the model the run is meant to measure
   and confirm that `pricing.ts` has the right row for it (see "Cost").

The command, run from `packages/server`:

```bash
bun eval/agent/run.ts --config run-config.json --tasks tasks.json --run-dir <dir> \
    --live --server-config <config.json> --max-trials 50      # pilot: the first 50 trials
bun eval/agent/run.ts --config run-config.json --tasks tasks.json --run-dir <dir> \
    --live --server-config <config.json>                      # the rest, same run directory
```

Before the first request it prints `LIVE RUN`, the model, the declared primary contrast, the number of
trials it will run, what the directory has already spent and the maximum possible cost. Exit code 0 is
a finished invocation, 3 a run that stopped itself (cap reached, or aborted), 1 a refusal to start.

### Cost

**At most 60 USD per run directory** with the example config (`capUsd`), across the pilot and every
resume. Sixty tasks in three arms at one repetition are 180 trials.

- The next trial starts only when `spent + maxTrialUsd + overshootReserveUsd <= capUsd`, so the run
  stops before the trial that could cross the cap. `spent` is read from the run directory.
- `maxTrialUsd` (0.25) is passed to the client as `--max-budget-usd`. The client checks its budget
  between turns, so a trial can run past it by one turn; `overshootReserveUsd` (1.00) is kept free for
  that. The 60 USD statement holds as long as one turn costs less than the reserve. A trial that went
  over its ceiling is listed in `summary.json` (`overCeilingTrials`).
- A trial's cost is computed from its token usage per model and `PRICE_TABLE` in `pricing.ts`, the
  only place a price is written. The cap charges the larger of that and the cost the client reports.
  A model with no row is priced at the table maximum and named in `unpricedModels`. A trial that
  timed out is charged its full ceiling; so is a trial that started and left no record.
- **The prices in `pricing.ts` are per model family and were not checked against the provider's
  current price list.** Check them before paying.
- A new run directory starts a new cap. If the pilot leads to a changed config or task file, the old
  directory cannot be resumed: lower `capUsd` in the new config by what the old directory spent.

## Run config

`run-config.example.json` has every field. `primaryContrast` (`metric`, `arm`, `baseline`) has no
default: it is declared in the config, written to `<run-dir>/run-config.json` before the first trial,
and a resume with a different config, task file or client kind is refused. A live run also records
a sha256 of the effective server config (the file as the server loads it, environment overrides
included), and a resume under a different one is refused. The fingerprint covers the configuration,
not the contents of the cache directory. `metric` is `success`, `toolCalls` or `tokens`.

One invocation at a time may run trials in a run directory. The first creates `<run-dir>/run.lock`
(its pid, host and start time) and removes it when it ends; a second one stops with an error that
names the holder. A lock is never taken over automatically, because a holder on another host cannot
be checked. After a crash that left the file behind, make sure that process is gone and delete
`run.lock` by hand; the trial that was in flight is then charged its full ceiling and run again.

## Task file

A JSON array of `{ "id", "question", "answer": { "allOf": [...], "anyOf": [...] }, "sources": [...] }`.
The agent must end its reply with `ANSWER: ...`; the checker looks only at the text after the last
marker, lower-cased with whitespace collapsed. Every `allOf` string must be in it, and one `anyOf`
string when any is given. A string matches as a whole word: `"7"` does not match `17`, and `red` does
not match `hundred` or `reds`, so list each accepted form under `anyOf`. The rule reads letters that have a case and ASCII digits; in a script without case (Chinese, Japanese, Thai) a string still matches anywhere. An occurrence directly after `not`, `no`, `never` or `n't` does not count, so `ANSWER: not teal` does not pass a task that accepts `teal`; the checker reads no further than that. `sources` is for audit and is never shown to the agent. A task whose question contains one of
its own answer strings, as a whole word, is refused at load.

A trial that ran with a tool list other than its arm's makes the run invalid. The run stops, the
summary says `INVALID`, and the directory is not resumed: start again in a new `--run-dir`.

## Output files

All under `--run-dir`:

| file | meaning |
| --- | --- |
| `run-config.json` | the config, the task file's sha256, the client kind and, for a live run, the server config fingerprint the run started with |
| `run.lock` | present while an invocation is running trials here |
| `trials/<task>__<arm>__r<rep>.json` | one finished trial: pass or fail, the final text, token usage per model, computed, reported and charged cost, the tools it was shown, every tool call (a `blocked` call was refused by the proxy), turns, timeout. Written once and never rewritten |
| `started/<id>.json` | a trial that started and has no record yet. One left after a crash is moved to the ledger below on the next start |
| `lost-attempts.jsonl` | trials that started and never recorded, each charged its full ceiling; the summary's total cost includes them and says so |
| `work/<id>/` | live runs only: the client transcript (`client.out`), the proxy log (`tap.jsonl`), the trial's server config |
| `summary.json`, `summary.md` | per-arm task success, mean tool calls and mean billable tokens; every contrast paired by task with a bootstrap 95% interval and a permutation p (`eval/stats.ts`), the declared one marked primary; the leakage check; token usage per model |

Stopping the process loses at most the trial in flight. Running the same command again skips every
recorded trial. `--report-only` rewrites the two summary files from the records without running
anything; it refuses a config or task file that differs from the ones the run was started with, so a
report cannot name a contrast that was not the declared one.

## Control-arm leakage

The control arm has no tool, so a correct control answer came from somewhere other than the vault:
the model already knew it, or the question gives it away. `summary.json` reports the control success
rate, the tasks the control arm answered (`leakedTasks`), any control trial that was shown a tool or
tried to call one (`controlToolAttempts`), and the primary contrast again without the leaked tasks.
The run is flagged (a `LEAKAGE` banner in `summary.md`) when the control success rate is above
`leakage.maxControlSuccessRate` (0.10) or any control trial reached a tool. No task is dropped
silently: both versions of the primary contrast are printed.

## Tests

`test/agent-eval-harness.test.ts` (arms, pricing, cap, resume, report, leakage) and
`test/agent-eval-live-gate.test.ts` (the `--live` gate with process spawning and `fetch` replaced by
mocks, the live client's command line, the proxy filter). Neither calls a model.
