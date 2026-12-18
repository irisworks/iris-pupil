# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Status

This repository now has the initial TypeScript/Node ESM scaffold for the Phase 1 Pupil MVP. The package exposes a `pupil` CLI, scenario schema/loader modules, and an IRIS-compatible mock HTTP agent for local tests.

## Commands

```bash
npm install
npm run build
npm run check
npm test
node dist/cli/index.js --help
node dist/cli/index.js validate examples/scenarios/iris-basic.yaml
node dist/cli/index.js discover examples/scenarios
node dist/cli/index.js mock-agent --port 5050
```

During local development, run the CLI through `node dist/cli/index.js` after `npm run build`. Default project settings live in `pupil.config.yaml`; `src/core/config.ts` resolves `${ENV_VAR}` and `${ENV_VAR:-default}` references before validation, matching bash semantics: plain `${ENV_VAR}` substitutes a set-but-empty value as an empty string and only errors if the variable is genuinely unset, while `${ENV_VAR:-default}` falls back to `default` whenever the variable is unset _or_ empty.

Every command that touches the config accepts `--config <path>` and `--profile <name>`. A profile is deep-merged over the top-level blocks, and only the selected profile is env-resolved, so an unset `${VAR}` in a profile you are not running is not an error. Because profiles are validated before that resolution, their numeric fields also accept `${VAR}` templates - the real numeric check happens after the merge.

Driver precedence for `pupil run` is `config.driver.config` < the scenario's own `driver.config` < CLI flags, so a project default never silently overrides a value a scenario set deliberately. The config's `driver.preset` fills in only for scenarios that name no preset. If no scenario path is given, `run` uses the config's `scenarios` field. Relative `scenarios` and `history.dir` values resolve against the process working directory, not the config file's directory.

The read-only commands (`list`, `report`, `baseline`, `score`) need nothing from the config but `history.dir`, so an unreadable ambient `pupil.config.yaml` degrades to `.pupil` with a warning instead of failing; naming `--config` or `--profile` explicitly still fails loudly.

## `pupil init` and the quickstart

`pupil init [dir]` (`src/init/scaffold.ts`) writes `pupil.config.yaml`, `evals/hello.yaml` and `.github/workflows/pupil.yml` (the Pupil Action, pinned to `v<cli version>`). It checks every target path before writing any, so a collision (without `--force`) leaves the directory untouched; `--no-ci` skips the workflow. Only env var names are written, never keys, and `--base-url`/`--api-key-env` are validated because they are interpolated into YAML. The defaults point at the local mock agent so the first run is green. `src/init/scaffold.test.ts` runs init in a temp dir and then the generated scenario against the in-process mock agent, and also parses the README's sample scenario with the real schema. User doc: `docs/quickstart.md`. The 15-minute claim there is a target, not a measurement.

## GitHub Action

`action.yml` (repo root, composite) wraps `pupil run --baseline --junit`; `docs/github-action.md` is the user doc. The PR-comment helper lives in `src/action/` and ships in the npm package (`dist/action/postComment.js`), because the Action installs `@irisworks/pupil@<exact version>` rather than building this repo. `src/action/summary.ts` is the allow-list that decides what a PR comment may contain (counts, verdicts, sanitized scenario ids - never reply text, reasons or tool args); IRIS-274 replaces `toPublicSummary` and keeps `PublicSummary`. Comment failures (fork/read-only token, API errors) never fail the check; the job's result is `pupil run`'s exit code. It only reads the `--json` shape, so it adds no schema change.

## OpenAI-compatible presets

`preset: openai-chat` (`/chat/completions`) and `preset: openai-responses` (`/responses`) work with only a `baseUrl`; see `docs/openai-presets.md`. They rely on the REST driver's opt-in `conversationState: { type: history }`, where the driver keeps the transcript and exposes it to the send template as `{{messages}}` (no create/close requests). The key comes from the env var named by `apiKeyEnv` (default `OPENAI_API_KEY`), never from a literal.

## Langfuse Enrichment

`pupil run` enriches each scenario result with Langfuse trace evidence (trace id/url, cost, tokens, tool calls) as soon as the scenario finishes, so cost and token thresholds are scored against the enriched metrics. It is best-effort: lookup failures are recorded in `metadata.langfuse` and never change a run's verdict.

Correlation now tries direct trace-id lookup first: the runner generates a W3C trace id per
scenario attempt and sends it as a `traceparent` header on every driven request. If the agent's
OTel instrumentation adopts it (standard HTTP auto-instrumentation does this for free), Pupil
resolves the trace by that known id with a single direct lookup — no polling. If the agent doesn't
propagate it, correlation falls back unchanged to the existing session-based poll. Either way,
`metadata.langfuse.correlationStrategy` records which one actually resolved the trace
(`"traceparent"` or `"session"`).

That still holds: a failed lookup produces `Verdict.Skip`, which has the same severity as `Pass`.
But tool assertions now _depend_ on this evidence and skip without it, so a green run with skipped
tool assertions means "not checked", not "verified" - see Tool Assertions below and
`--require-trace`.

Enrichment is pluggable: the runner accepts any `TraceSource` implementation via `traceSource` in `RunScenarioOptions`. Pass `LangfuseTraceSource.fromSettings(config.langfuse)` to use Langfuse, or implement `TraceSource` for another backend. Omitting `traceSource` falls back to Langfuse configured from the environment; `false` disables enrichment entirely.

Configuration comes from `pupil.config.yaml`'s `langfuse` block first, then the environment (`LANGFUSE_HOST` - `LANGFUSE_BASE_URL` is also accepted - plus `LANGFUSE_PUBLIC_KEY` and `LANGFUSE_SECRET_KEY`). Config values win over env values when both are present. `enabled: false` or `pupil run --no-langfuse` disables it. Because Langfuse ingestion is asynchronous, lookups poll for up to `langfuse.waitMs` (default 25s) before recording a skip. Pupil performs one immediate lookup, then uses `langfuse.initialDelayMs` (default 8s, discounted by scenario runtime) before the second lookup and exponential backoff after that. Each individual HTTP lookup is bounded by `langfuse.timeoutMs` (or `LANGFUSE_TIMEOUT_MS`, default 3s), which slower Langfuse Cloud responses may need raised.

## CI Gating

`pupil run` can gate a pipeline on its own: `--baseline` compares against the run id in
`.pupil/baseline` and exits 1 on regression, `--strict` also fails on `needs_review`, `--json`
emits a machine-readable payload on stdout while progress moves to stderr, and `--junit <path>`
writes a JUnit report. A markdown summary is appended to `$GITHUB_STEP_SUMMARY` whenever that
variable is set.

Two deliberate asymmetries: `--junit` fails the run if the file cannot be written, because the user
asked for it, while a failed `$GITHUB_STEP_SUMMARY` append only warns, matching the best-effort
rule used for Langfuse. And a missing baseline warns on stderr but does not fail, so a first CI run
can establish one.

Regression thresholds live in the `compare` block of `pupil.config.yaml`
(`latencyThresholdPct` as a percent, `latencyThresholdMs`, and per-metric `metricThresholds`).
`src/history/compareOptions.ts` resolves them for both `pupil run --baseline` and `pupil compare`
so the two commands cannot disagree; `--latency-threshold-ms` and `--latency-threshold-pct`
override the config per invocation.

## Target Identity

`pupil run` stamps each `RunResult` with a `target` identity so `pupil compare` can tell whether two runs were actually exercising the same agent. Configure defaults in `pupil.config.yaml`'s `target:` block (`system`, `environment`, `version`, `fixtureSet`), and override any of them per-run with `--system`, `--environment`, `--target-version`, `--fixture-set`. `mode` is not configurable — `pupil run` always stamps `mode: "driven"`; there is no CLI flag for it.

`pupil compare <baseRunId> <currentRunId>` exits with one of three codes:

- `0` - no regressions found.
- `1` - regressions found.
- `2` - a hard target-identity mismatch (`system`, `mode`, or `fixtureSet` differ, including one side missing the field) was detected between the two runs. The comparison is refused as invalid rather than scored, since diffing a stubbed run against a live one (or vice versa) isn't meaningful. `environment`/`version` mismatches are "soft" and only produce a warning, not exit 2.

Any run recorded before this feature shipped has no `target` at all, which counts as a hard mismatch on `mode`. This means existing users will hit exit code 2 the first time they run `pupil compare` against an old baseline after upgrading. The fix is `pupil baseline <newRunId>` to establish a fresh, tagged baseline going forward.

## Tool Assertions

Scenarios can assert on the agent's trajectory, not just its reply text. Five assertion types
read `trajectory.toolCalls`, which `pupil run` populates from trace evidence:

- `tool_called` - the tool ran; optional `times` is an exact count.
- `tool_not_called` - the tool never ran.
- `tool_call_count` - `min`/`max` bounds; omit `tool` to count every call.
- `tool_order` - the listed tools appear in that relative order.
- `tool_args` - some call to the tool had matching arguments.

Matching is deliberately lenient so an assertion goes red only when the thing it names changed:
tool names match exactly unless `match: glob` is set, `tool_order` matches a **subsequence** (other
tools may appear in between), and `tool_args` is a **subset** match (extra keys in the actual
payload are ignored). Arrays inside `tool_args` compare by exact position and length.

Because IRIS returns `{text}` only, tool calls are invisible through the agent's public interface
and every tool assertion depends on a `TraceSource`. When no evidence is available the assertion
**skips** rather than failing: `Verdict.Skip` has the same severity as `Pass`, so a tracing outage
cannot turn a pipeline red. The distinction that matters is `undefined` versus `[]` -
`undefined` means the backend does not report tool calls at all (skip), while `[]` means a trace
was found showing zero calls, which is real evidence and scores normally. An agent that silently
stops calling a tool therefore fails, which is the regression these assertions exist to catch.

Skips are reported loudly - the plain terminal summary (a `WARNING:` line when any tool assertions
skipped), `--json` (`toolEvidenceSkips`), and the `$GITHUB_STEP_SUMMARY` markdown all say how many
assertions went unverified. For gates where "we could not check" must fail, set `requireTrace: true`
in `pupil.config.yaml` (including per-profile, so a `staging` promotion gate can require trace
evidence while per-PR runs don't) or pass `pupil run --require-trace`; it escalates only those
skips, leaving unrelated ones untouched. The recommended split is default (skip) on per-PR runs and
`--require-trace` on a staging-to-production promotion gate.

One honest limit: tool ordering comes from the trace backend's `startTime`, so `tool_order` is
reliable for sequential tool use and best-effort for parallel or concurrent calls that share a
millisecond.

### Tool metrics

Trace enrichment records two tool metrics, which catch different regressions:

- `tool_calls` — unique tool names used. Rising means the agent's scope
  changed: it reached for a tool it never used at baseline.
- `tool_invocations` — total number of tool calls. Rising means the agent got
  less efficient: retry loops, redundant lookups. `tool_calls` structurally
  cannot detect this, since one call each to N different tools and N calls to
  one tool are identical under it.

Gate them per scenario under `expect.thresholds`, or across runs via
`compare.metricThresholds` in `pupil.config.yaml` — `pupil compare` diffs every
recorded metric, so both are regression-tracked with no extra wiring. Both come
only from trace evidence: without it the threshold **skips** rather than fails,
matching the tool-assertion rule above. `--require-trace` escalates those skips
too. `examples/scenarios/iris-tool-efficiency.yaml` shows both in use.

`tool_calls` keeps the meaning it has always had — unique tool count. An
earlier draft of this feature considered changing it to total invocations;
`tool_invocations` is that total-count metric under its own name instead, so
no existing `tool_calls` threshold or baseline can silently start scoring
something different.

## LLM Judge

Scenarios can ask a model to score the agent's final reply against a custom rubric, for qualities
text/jsonpath assertions can't express (tone, correctness of an open-ended answer, adherence to a
policy). A scenario opts in with `expect.judge.enabled: true` (default `true` when the block is
present at all) plus a `prompt` and a `rubric: {choices, choiceScores}` - `choices` is the list of
labels the model may pick, `choiceScores` maps each one to a `Verdict`, and every choice must have
a matching score or the scenario fails schema validation.

Judge configuration lives in `pupil.config.yaml`'s `judge` block (`baseUrl`, `apiKey`, `model`,
`timeoutMs`) first, then the environment (`JUDGE_BASE_URL`, `JUDGE_API_KEY` - `LITELLM_API_KEY` is
also accepted - `JUDGE_MODEL`, `JUDGE_TIMEOUT_MS`), matching the config-over-env precedence used
for Langfuse. A judge is "configured" once `baseUrl` resolves - no API key is required, since some
OpenAI-compatible backends (Ollama, vLLM) don't need one. `judge.model` in a scenario overrides the
project-level `model`, so one LiteLLM-routed backend can serve multiple judge models per scenario.

The provider mirrors Autoevals' forced-tool-call trick: it POSTs to `${baseUrl}/chat/completions`
with a `select_choice` tool whose `choice` field is enum-constrained to the rubric's `choices`,
forces `tool_choice` to that function, and puts a free-form `reasoning` field _before_ `choice` in
the tool schema so the model reasons before it commits. The response's `choice` is looked up in
`choiceScores` for the verdict; `reasoning` (or the raw choice, if the model didn't explain itself)
becomes the score's `reason`.

There are three ways a judge score comes back as `Verdict.Skip` rather than a real verdict, and
only two of them are "we tried and failed":

- No judge is configured at all (`judge` block resolves to nothing) - reason
  `"LLM judge not configured"`. This is a deliberate absence, not a failure, so `--require-trace`
  never escalates it.
- A judge is configured but the scenario sets no `judge.prompt`/`judge.rubric` - nothing to check.
- A judge is configured and the scenario asks for a verdict, but the call itself failed (timeout,
  non-2xx, malformed tool-call arguments, or a returned `choice` absent from `choiceScores`) - the
  error message becomes the skip's `reason`.

The last two carry the same escalatable marker tool assertions use, so `--require-trace` turns
"we tried and failed to check" into a failure while leaving "no judge configured" as a skip either
way - matching the Tool Assertions policy above. `examples/scenarios/factorial-write.yaml` and
`factorial-refine.yaml` show a 3-choice `PASS`/`NEEDS_REVIEW`/`FAIL` rubric in use;
`examples/scenarios/factorial-judge-rubric.yaml` shows a lettered, non-linear `choiceScores` map
(choices don't have to sort monotonically into verdicts) mirroring Autoevals' own
`templates/factuality.yaml` pattern.

## Seeded Conversation State

Scenarios can start mid-conversation without paying for every turn that got them there. An
optional `seed:` block runs before the scenario's own asserted `turns:`:

```yaml
seed:
  strategy: replay # replay | fork | inject
  turns:
    - user: "..." # scaffolding - never asserted, optimized aggressively
turns:
  - user: "..." # the asserted turns
```

`seed.turns` entries have no `expect` field - the schema itself makes "seed turns are never
asserted against" true, not just documented. Three strategies, in the order they were built:

- `replay` - actually sends each seed turn through the driver first. Costs real requests, but
  works against any agent; no capability check.
- `fork` - replays the seed turns to build real state, then asks the driver to fork that session
  via a `fork` request template on `RestDriverConfig`, and runs the asserted turns against the
  fork.
- `inject` - skips replay entirely and asks the driver to create a session directly from a
  history payload, via an `inject` request template.

`fork` and `inject` mirror the existing optional `close` request template: a scenario requesting
one of them is checked against the driver's configured templates before any request is made, and
an unsupported combination fails immediately with a clear error - never an ambiguous timeout or a
guessed endpoint.

`ScenarioResult.turns` and `Trajectory.steps` include the seed turns (flagged `isSeed: true`), so
a broken seed turn is debuggable rather than invisible - but `ScenarioResult.metrics.turns` counts
only the asserted turns, and seed turns are never passed to assertion evaluation.

One honest limit: `replay` and `fork` make real driver calls during the seed phase, so a tool
triggered while seeding is indistinguishable - in Langfuse's session-level trace - from one
triggered during the asserted turns. Pupil filters `trajectory.toolCalls` (and the derived
`tool_calls`/`tool_invocations` metrics) to drop anything timestamped more than a small clock-skew
tolerance before the seed phase finished - the tolerance absorbs drift between Pupil's host clock
and the trace backend's, so an asserted-phase call is never discarded for landing "just before"
the boundary. Anything whose timing cannot be proven - no timestamp at all, or one that does not
parse - is kept rather than guessed away, and an unparseable boundary disables filtering entirely;
so a backend that doesn't report usable `startedAt` values can still leak seed-phase tool activity
into tool assertions. `inject` has no seed-phase traffic, so this limitation does not apply to it.

## Invariants

Scenarios and the project as a whole can declare input-free checks that hold for _any_
conversation - `invariants:` in a scenario, plus an optional repo-wide policy file at
`config.invariants.file` (path resolves relative to the config file). Both layers compose as a
pure union: every check from both is always evaluated, and neither layer can suppress or
override the other. Each entry is exactly one existing `assertion` (any assertion type the
scenario schema supports, not just the five tool assertion types) or `threshold` (any metric,
including the trace-derived `tool_calls` and `tool_invocations`), plus an optional
`maxViolationRate` in `[0, 1]`. Tool assertions and thresholds are genuinely input-free and safe
for both drive mode and population evaluation. Text and jsonpath assertions are input-bound: a
future `pupil observe` (IRIS-164) sample with no conversational turns would resolve
`response.text` to `undefined` and fail every sample - a spurious 100% violation rate rather than
a skip - so use them here with that in mind.

`pupil run` evaluates every composed invariant against the single trajectory the scenario just
produced (one sample). The evaluator itself has no "drive mode" special case: strictness falls
out of the arithmetic - a single sample's violation rate is always 0 or 1, so any
`maxViolationRate` below 1 rejects a single violation. Setting `maxViolationRate: 1` is therefore
a deliberate way to exempt a check from `pupil run` enforcement while still declaring it for
population evaluation later. `config.invariants.defaultMaxViolationRate` is a fallback used only
when a check sets no `maxViolationRate` of its own; it has no effect on today's one-sample
evaluation beyond that same arithmetic, and becomes materially useful once `pupil observe`
(IRIS-164) evaluates invariants over a population of production traces.

Skip semantics follow the same rule as tool assertions and trace-derived thresholds elsewhere:
a sample that cannot be checked (missing tool-call evidence, a trace-only metric absent) is
excluded from the violation count rather than treated as compliant. If every sample skips, the
invariant itself skips - and `--require-trace` escalates that skip to a failure exactly like it
does for tool assertions and thresholds today.

Invariant scores are named `invariant:<repo|scenario>:<inner assertion/threshold name>` and flow
through the same `scores` array, verdict aggregation, `--require-trace` policy, JSON output, and
JUnit report as every other score - there is no separate invariant verdict type.

`examples/scenarios/iris-invariants.yaml` shows a scenario-level `invariants:` block covering a
tool-scope assertion, a tool-presence assertion, runner-computed thresholds, a trace-derived
threshold with an explicit `maxViolationRate`, and the `maxViolationRate: 1` opt-out edge case.
`examples/invariants/` adds a standalone demo config (`pupil run --config
examples/invariants/pupil.config.yaml`) that composes a repo-level policy file
(`repo-policy.yaml`) with that same scenario, to show the pure-union composition rule without
touching the project's own `pupil.config.yaml`.

### `pupil observe`

`pupil observe <population>` evaluates only the repo-level invariant policy (never a
scenario's own `invariants:` block — production traffic isn't tied to one scenario id)
against a named population of production traces fetched from Langfuse. Populations are
defined under `observe.populations.<name>` in `pupil.config.yaml` (`name`, `tags`, `userId`,
`since`, `until`, `limit`); every field except `since` is optional, and CLI flags
(`--since`, `--until`, `--name`, `--tag`, `--user-id`, `--limit`) override the configured
values the same way `pupil run` flags override scenario driver config. `since`/`until`
accept `"now"`, a relative duration (`24h`, `7d`, `30m`), or an ISO 8601 timestamp. A
population name that isn't in `observe.populations` still works as long as `--since` is
supplied via CLI flags - the config entry is optional scaffolding, not a required registry.

The fetch goes through Langfuse's `v2/observations` endpoint rather than the `v1 traces`
endpoint `pupil run`'s single-trace lookups use - Langfuse's own migration guidance
documents a full-table-scan risk for `v1` queries with no bounded time filter, which only
matters at population scale. Each distinct trace becomes one sample fed to
`evaluateInvariants`, exactly as `pupil run` feeds it a single sample - the evaluator has no
mode-specific code path.

`pupil observe` shares `pupil run`'s full CI-gating surface (`--json`, `--junit`, `--strict`,
`--baseline`, `--require-trace`) and writes to the same `.pupil` history via
`JsonRunHistoryStore`, stamped `target.mode: "observed"`. The existing hard target-identity
mismatch rule (exit code 2) already guarantees an observed run is never diffed against a
driven baseline. A config or fetch failure (bad Langfuse credentials, unknown population
name, network error) fails the command outright with no history write, since there is no
partial result to fall back to; an empty population still evaluates through the existing
zero-samples branch, which returns `Verdict.Skip` for every check — the same severity as `Pass`,
so an empty population reports green by default. That skip carries the same escalatable
marker as a missing trace, so `--require-trace` turns a checked-nothing population run into a
failure instead of a silent green. `pupil observe` also warns on stderr when no repo-level
invariants are configured at all, and rejects a resolved time window where `since` is not
strictly before `until`.

`v2/observations` is cursor-paginated (`meta.cursor`, max page size 1000), and `pupil observe`'s
default `--limit` of 100 means the cursor loop rarely runs more than once for a typical
population — the first page already fills the limit for anything but a very small time window.
The change that matters for most real usage isn't the multi-page loop itself; it's what happens
at the boundary of whatever page(s) were fetched: results are sorted `startTime` descending
across every observation rather than grouped by trace, so a single trace's observations can
straddle a page boundary, and a trace larger than `--limit` (an IRIS conversation can easily
exceed 100 observations) can otherwise fill an entire page on its own.
`LangfuseTracePopulationSource.fetch` follows `meta.cursor` across pages until it is exhausted,
the requested `limit` is reached, an empty page is returned, or a hard 20-request safety cap
trips (a guard against a misunderstood cursor contract, not a documented Langfuse limit).
Whenever the loop stops for a reason other than a genuinely exhausted cursor, the last-fetched
trace is dropped rather than kept with a possibly-incomplete tool-call count - under-reporting
one trace's presence is preferred over silently under-reporting its tool calls - and `fetch()`
emits a `console.error` `WARNING:` naming the drop, since a silently emptied population would
otherwise evaluate every invariant to `Verdict.Skip` and roll up to a green `Pass` with nothing
printed anywhere.

Both dependencies below were confirmed against a live Langfuse instance (a minimal, read-only
structural check - row shape and ordering only, no trace content persisted), not just assumed:

- `extractToolCalls`'s reliable signal for IRIS's OTel-ingested tool observations is
  `metadata.attributes["langfuse.observation.type"]`, and the `fields` request parameter asks for
  `metadata` explicitly (`core,basic,io,trace_context,metadata`). Confirmed live: every returned
  row carries a populated `metadata` object, and `metadata.attributes["langfuse.observation.type"]`
  is present on the subset of rows that are tool-type observations, matching what `extractToolCalls`
  expects.
- The trailing-trace drop logic depends on `v2/observations` returning results sorted by
  `startTime` descending even though `buildV2ObservationsUrl` never requests a sort/orderBy
  parameter explicitly. Confirmed live: results are descending both within one page and across
  cursor-paginated pages (the first row of a later page has an equal-or-earlier `startTime` than
  the first row of the page before it).

This was checked once against one live project's recent data, not load-tested or checked across
every Langfuse deployment configuration - if the hosted API's behavior here ever changes, revisit
this note.

## Repeat Runs and Pass-Rate Gating

Agents are nondeterministic, so a scenario can run several times and be gated on a pass rate instead of one sample. Set `repeat: N` (and optionally `passRate: 0.8`) in the scenario, or pass `pupil run --repeat N`, which overrides the scenario's `repeat`. `passRate` is a fraction in `(0, 1]` and defaults to `1` (every run must pass). With `repeat: 5, passRate: 0.8`, 4 of 5 passes the gate and 3 of 5 fails it. A scenario that runs once is untouched: no `attempts`, no `repeat` summary, same verdict rules as before.

- Each repetition is a fresh conversation (its own driver, session, `originThreadTs` suffixed `:repN`, and trace id), run sequentially. Every repetition is scored on its own - assertions, thresholds, judge, invariants - exactly like a single run.
- The scenario verdict comes from the rate, not the worst run. A repetition counts as passed when its verdict is `pass` or `skip`; `fail`, `needs_review` and `error` repetitions count as not passed. When the gate holds the verdict is `pass`. When it does not: `error` if every non-passing repetition errored (an infrastructure problem, not a verdict on the agent), `needs_review` if every non-passing one was `needs_review`, otherwise `fail`. A `repeat:pass_rate` score records the decision, e.g. `4/5 runs passed (80%), required 80%`.
- `ScenarioResult.attempts` records every repetition (verdict, latency, cost, tokens, first failure reason, infra retries, session id) and `ScenarioResult.repeat` the aggregate (`runs`, `passed`, `passRate`, `requiredPassRate`, p50/p95 latency and cost, total cost; nearest-rank percentiles). The result's turns/scores/metadata come from a representative repetition - the first passing one when the gate holds (a flaky pass is not painted red), the worst one when it does not. Numeric `metrics` are the median across repetitions plus `repeat_runs` and `pass_rate`, so `pupil compare` diffs the typical run, not an outlier.
- **`retries` versus `repeat`**: `--retries` is for infrastructure errors only (transport failures, timeouts, HTTP 408/429/5xx) and re-runs the _same_ repetition; an assertion or threshold failure is never retried, because that is a result, not noise - `repeat`/`passRate` is the way to tolerate it. A repetition whose retries run out is an `error` repetition and counts against the rate. Retries consumed are recorded per attempt (`infraRetries`).
- `pupil compare` (and `run --baseline`) is rate-aware: a pass-rate drop that exceeds `compare.passRateDropThreshold` (a fraction, default `0.2`) **and** is more than one run's worth (`drop > 1/runs`) is a regression even when both verdicts still pass, so a single flaky attempt never regresses a scenario. A result with no `repeat` (all history from before this feature) is n=1 with a rate of 0 or 1, so old baselines still compare. Comparison scenarios carry `beforePassRate`/`afterPassRate`/`beforeRuns`/`afterRuns`, and the summary counts `passRateRegressions`.
- Exit codes follow the scenario verdict (`fail`/`error` exit 1; `needs_review` only with `--strict`). `--json` adds `repeat` and `attempts` per scenario, `--junit` adds the per-attempt detail as `<system-out>` on the testcase, the console and `$GITHUB_STEP_SUMMARY` list rates and per-attempt lines. `examples/repeat/iris-repeat.yaml` shows the YAML.

This is schema `1.1` (additive; see Schema Compatibility), with `tests/fixtures/runs/v1.1-repeat.json` as its fixture.

## Flake Tracking and Quarantine

The usual way an eval gate dies is one noisy scenario. Pupil measures noise from history and lets a scenario keep running without gating.

- **Flake rate** (`src/history/flake.ts`, `pupil flaky`): per scenario, over the last `flake.window` (default 20) runs against the same target (`system`, `mode`, `fixtureSet`, the same hard fields `compare` uses). Each run contributes its pass/fail outcome, or every repetition's outcome when it repeated (IRIS-252). `error` and `skip` outcomes are ignored: infra errors say nothing about the agent. The rate is the **flip rate** - pass/fail transitions over consecutive outcomes - so green-then-red-forever (a regression, one flip) is not a flake while alternating is. A scenario is flagged when it has both passes and failures, at least `flake.minOutcomes` (default 5) outcomes and a flip rate >= `flake.threshold` (default 0.2). Stats carry the pass rate with a Wilson 95% interval. Flagged and not yet quarantined means `quarantineReview: true`: a human decides; Pupil never quarantines on its own. Config: `flake: {window, minOutcomes, threshold}` (per-profile too); `pupil flaky` flags `--window/--min-outcomes/--threshold/--all/--json` override it.
- **`quarantine: true`** on a scenario: it still runs and is scored, and `ScenarioResult.verdict` is the real one, but `ScenarioResult.quarantined` is set and it is excluded from the run verdict, the `passed/failed/needsReview/errors` counts (counted in `summary.quarantined`), the exit code, `compare`/`--baseline` regressions and the JUnit failure count. It is never silent: the console prints a `QUARANTINED:` block, `--json` has top-level `quarantined[]` and `scenarios[].quarantined`, JUnit renders a skipped testcase whose message and `<system-out>` carry the real verdict, and the step summary has a "Quarantined scenarios" table. `pupil run` also prints/serialises (`flaky[]`) the flaky scenarios among those it just ran; flagging is advice and never changes the exit code. A run where every scenario is quarantined has verdict `skip`, not `pass`. Because `quarantine` lives in the scenario file, changing it is a gate change: review scenario-file diffs (e.g. CODEOWNERS on the scenarios directory) the way you would a threshold change.
- **Verdicts say what changed**: `compare` scenarios carry `changedBehavior[]` (scores that crossed pass/fail, named, with the reason, e.g. `tool_called:search: pass -> fail (...)`), repeat summaries carry `passRateCi`, and comparison scenarios carry `beforePassRateCi`/`afterPassRateCi`; pass-rate regression reasons quote the interval.

This is schema `1.2` (additive), with `tests/fixtures/runs/v1.2-quarantine.json` as its fixture and `examples/repeat/iris-quarantined.yaml` as the YAML.

## Schema Compatibility

Pupil's result documents have a published, versioned shape: `RunResult` (the files in `.pupil/runs/`), `RunComparison` (compare output), `RunJsonOutput` (`pupil run --json`), and `ReplayDiff`. JSON Schemas for each live in `schemas/`, are **generated from the TypeScript types** by `scripts/schemas.mjs` (never hand-edited), and carry `x-pupil-schema-version`. Instances carry `schemaVersion` (`"<major>.<minor>"`, `SCHEMA_VERSION` in `src/core/schemaVersion.ts`). It is independent of the npm package version. JUnit and the markdown step summary are derived from `RunResult` and have no schema of their own, but must keep working for every fixture. The schemas allow additional properties on purpose: a reader on schema `1.0` must accept a `1.3` file.

Rules:

- **Additive changes** (a new _optional_ field) stay in the same major; bump the minor.
- **Readers default missing new fields** instead of failing. `normalizeRunResult` (`src/history/load.ts`) is the single place old files are defaulted, and each default is reported as a `WARNING:` through `JsonRunHistoryStore`'s `onWarning`. New required fields are not allowed within a major: make them optional and default them on read.
- **Removing or renaming a field, or changing its meaning** (units, verdict semantics, what a metric counts) bumps the major. A build refuses a run from a newer major with a clear error, and warns on a newer minor.
- **Strict validators move in the same commit as the schema**: zod schemas, the generated files in `schemas/`, `normalizeRunResult`, and fixtures all change together.
- **Adding a field requires adding or updating a fixture** under `tests/fixtures/runs/` (or `replay-diffs/`). `src/history/fixtures.test.ts` loads every fixture with current code, compares each against each other, runs the JSON/JUnit/step-summary reporters over it, and validates it against the schema. Fixtures are real files from earlier releases: never edit one to make a test pass, add a new one.

Workflow when you change a document type: edit the type, bump `SCHEMA_VERSION`, run `npm run schema:generate -- --note "what changed and why"`, add the fixture, commit `schemas/` (including `schema-history.json`) with the change. `npm run schema:check` (part of `npm run check`, so CI) fails if the checked-in schemas differ from the types, or the shape changed without a new version and history note.

Unversioned legacy files (written before this existed) are read as `1.0`. A run with no `target` is the known legacy case: it loads with a warning, and `pupil compare` against it exits 2 (see Target Identity).

**Replay diff (IRIS-248/249):** `ReplayDiff` in `src/core/replayDiff.ts` is a provisional contract so the diff has a schema before its producer exists. IRIS-249 must ship the diff stamped with `schemaVersion`, finalize that type through the workflow above, and add a fixture to `tests/fixtures/replay-diffs/` in the same PR.

## Dataset Scenarios and `pupil pin`

Full user doc: `docs/datasets-and-pin.md`. Code map:

- `src/scenario/dataset.ts`: CSV/JSONL parsing, `{{column}}` substitution, stable row ids, load-time validation. `loadScenarioFileAll` (`src/scenario/loader.ts`) expands a file with a `dataset:` block into one `Scenario` per row; the single-scenario `loadScenarioFile` refuses such a file. The raw scenario schema rejects `dataset` on purpose: expansion happens before normalization, so every generated row goes through the normal schema.
- Row ids are `<scenario id>/<idColumn value | first 8 hex of sha256(canonical row JSON)>`. Never switch to position-based ids: inserting a row would rename every later scenario and reset its baseline history.
- `src/trace/turns.ts` is the shared trace-to-turns extraction (`pupil pin` now, `pupil replay` later). `TraceRecord.conversation` carries it; `applyTraceEnrichment` copies explicit fields only, so conversation text never reaches run history and the result schemas are unchanged.
- `src/pin/`: `redact.ts` (best-effort secret/PII patterns), `index.ts` (renders the scenario YAML; `expect.manual.required` keeps a pin at `needs_review` so it can never pass unreviewed), `resolve.ts` (run id from history, else trace id from the `TraceSource`).

## What Pupil Is

Pupil is an open source framework for **continuous quality engineering for AI agents**: testing, evaluating, and preventing regressions as prompts, tools, models, and workflows evolve. It originated in the IRIS ecosystem but is designed to be framework agnostic.

## Design Principles (from README)

Any code written here should honor these:

- **Framework agnostic** - test any AI agent regardless of its underlying framework.
- **Black-box by default** - evaluate agents through their public interface, like a real user would.
- **Regression first** - the core job is detecting when previously working scenarios start failing.
- **Observability friendly** - integrate with existing tracing platforms such as Langfuse rather than replacing them.
- **Open and extensible** - connectors, evaluators, and scoring plugins should be easy to add.

## Intended Architecture

A central **Evaluation Engine** orchestrates scenarios against a target agent through pluggable **drivers**. Phase 1 starts with a generic REST driver and an `iris-http` preset; Slack, MCP, OpenTelemetry, hosted UI, and advanced benchmark workflows are out of scope for Phase 1.

The evaluation workflow: load a scenario -> execute it against the agent -> capture conversation and trace evidence -> score the outcome -> store results -> compare against previous runs to surface regressions.

Scenarios are YAML definitions with inputs, expected outcomes, thresholds, optional manual scoring, and optional judge blocks.

## Development Workflow

1. Keep scenario files readable and versionable YAML.
2. Keep core types/config in `src/core` and scenario-specific schema/loading in `src/scenario`.
3. Add drivers behind `src/driver` without coupling them to CLI command parsing.
4. Store run history as JSON or JSONL so regression output remains git-diffable.
5. Keep Langfuse as enrichment evidence, not the source of truth for Pupil results.

## Roadmap Priorities

Phase 1 is a thin REST-first MVP: scenario runner, REST driver, Langfuse enrichment, manual scoring, and JSON regression history.

Week 1: package/CLI scaffold, scenario schema, scenario loader, IRIS-compatible mock agent.
Week 2: generic REST driver, template engine, iris-http preset.
Week 3: runner, assertion/threshold evaluators, JSON history store.
Week 4: regression comparison, report/list/baseline commands, manual scoring.
Week 5: Langfuse enrichment, live IRIS examples, documentation polish.
