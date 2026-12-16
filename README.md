# Pupil: the agent gate you can trust

Pupil is a regression gate for AI agents. A team can trust it enough to block merges on it, and a
coding agent can run it in its own loop.

It is a CLI. You describe an agent scenario in YAML, Pupil drives the agent through its own
interface, and it returns a verdict and an exit code. It needs no account and no backend. History
is plain JSON files you can diff in git.

> **Status:** pre-1.0. The repository is at `0.1.0` and `@irisworks/pupil` is not on npm yet. The
> first release, `0.4.0`, is planned; see [CHANGELOG.md](CHANGELOG.md). Until then, install from
> source. Anything under [Roadmap](#roadmap) is planned, not shipped.

## Who it is for

- Teams shipping AI agents who want a merge-blocking regression check in CI.
- Coding agents (for example Claude Code or Codex) that run evaluations in their own loop.

## Why Pupil

1. **Verdicts you can trust.** A skipped check is never a pass. `--require-trace` turns "could not
   check" into a failure. Comparing runs against different targets is refused with exit code 2.
   Invariants carry violation rates. `--repeat N` runs a scenario several times and gates on a pass
   rate. Flake tracking and `quarantine: true` keep noisy scenarios from blocking merges. Result
   documents carry a versioned JSON Schema.
2. **One check from PR to production.** `pupil run --baseline` gates a pull request, a GitHub Action
   posts one PR comment, and `pupil observe` applies the same invariants to production traces.
3. **Built for agents writing the code.** A plain CLI, `--json` output, git-diffable history and no
   account. The MCP server, stable error codes and a coding-agent skill are on the roadmap.

Pupil is black-box by default: it evaluates an agent through its public interface, like a real
user, and it needs no SDK inside the agent. It is regression first: the question is whether a
scenario that worked still works.

## Install

From source (works today; needs Node 20 or newer):

```bash
git clone https://github.com/irisworks/iris-pupil
cd iris-pupil
npm ci
npm run build
node dist/cli/index.js --version
```

Once `0.4.0` is published, install from npm and pin an exact version in CI:

```bash
npm install --global @irisworks/pupil@X.Y.Z
pupil --version
```

`pupil --version` prints the package version and the commit the build came from (`unknown` if the
build had no commit to embed), so a result can be tied to the build that produced it. See
[RELEASING.md](docs/RELEASING.md) for pinning, the release cadence and the release steps.

The examples below call `pupil`. From a source checkout, use `node dist/cli/index.js` instead.

## Quickstart

In a new folder, `pupil init` writes `pupil.config.yaml`, `evals/hello.yaml` and a CI workflow.
Start the mock agent, then run:

```bash
pupil init
pupil mock-agent --port 5050 &
pupil run
```

Then point it at your own agent and gate your pull requests: [docs/quickstart.md](docs/quickstart.md).
The 15-minute target has not been timed with a new engineer yet.

To try a repeated example scenario from this repository instead, start the mock agent in one
terminal, then run it in another:

```bash
pupil mock-agent --port 5050
```

```bash
pupil run examples/repeat/iris-repeat.yaml --base-url http://127.0.0.1:5050
pupil list
```

`pupil run` prints a verdict per scenario and exits 0 on pass. It saves the run as JSON under
`.pupil/`.

## Writing scenarios

A scenario is a YAML file. This one, from `examples/repeat/iris-repeat.yaml`, runs five times in
fresh conversations and passes when at least four pass:

```yaml
id: iris-repeat
name: Iris basic response, repeated
driver:
  type: rest
  preset: iris-http
repeat: 5
passRate: 0.8
input: Hello Iris, confirm you are online.
expect:
  assertions:
    - type: contains
      target: response.text
      value: online
```

<!-- scenario-sample-end -->

What a scenario can check:

- Text assertions: `contains`, `not_contains`, `equals`, `regex`, `jsonpath`.
- Tool-trajectory assertions: `tool_called`, `tool_not_called`, `tool_call_count`, `tool_order`,
  `tool_args`. See `examples/scenarios/iris-tool-trajectory.yaml`.
- Metric thresholds such as `turns`, `latency_ms` and `cost_usd`.
- Repo-level invariants with a maximum violation rate. See `examples/invariants/`.
- Multi-turn conversations and seeded conversation state.
- An LLM judge (`expect.judge`) through an OpenAI-compatible endpoint, with a rubric per scenario.
  See `examples/scenarios/factorial-judge-rubric.yaml`.
- Manual scores with `pupil score`.
- Dataset-driven suites: a `dataset:` block (CSV or JSONL) generates one scenario per row with stable
  ids. `pupil pin <runId|traceId>` turns a failing run or production trace into a scenario file.
  See [docs/datasets-and-pin.md](docs/datasets-and-pin.md).

Check a file with `pupil validate <file>`, or a folder with `pupil discover <path>`.

Tool assertions need trace evidence. Without it they skip and stay green, unless you pass
`--require-trace` (or set `requireTrace: true`), which makes them fail.

## Trustworthy verdicts

- **Skip is never a pass.** A scenario that could not be checked is reported as skipped.
- **`--require-trace`** fails tool assertions when no trace evidence is available. Use it on
  promotion gates, and use profiles to stay lenient on pull requests.
- **`--repeat <n>`** runs each scenario n times in fresh conversations. The verdict comes from the
  scenario's `passRate` (default: every run must pass).
- **`pupil flaky`** shows per-scenario flake rates from run history and flags scenarios for
  quarantine review. Set `quarantine: true` on a scenario to keep it out of the gate. See
  `examples/repeat/iris-quarantined.yaml`.
- **Mismatched targets** are never compared. `pupil compare` exits 2 when the two runs have
  different target identity.

## CI gating

A single command gates a pipeline:

```bash
pupil run evals/flows --baseline --strict --junit reports/junit.xml
```

| Flag               | Effect                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------- |
| `--baseline`       | Compares the run against the stored baseline and exits 1 on regression. Warns and skips if no baseline is set. |
| `--strict`         | Also exits 1 when the verdict is `needs_review`. Without it, only `fail` and `error` exit 1.                   |
| `--json`           | Prints a machine-readable payload to stdout; progress lines move to stderr.                                    |
| `--junit <path>`   | Writes a JUnit XML report, creating parent directories as needed.                                              |
| `--config <path>`  | Uses a config file other than `./pupil.config.yaml`.                                                           |
| `--profile <name>` | Deep-merges the `profiles.<name>` block of the config over the top-level blocks (e.g. a staging base URL).     |

When `$GITHUB_STEP_SUMMARY` is set, Pupil appends a markdown verdict table to it automatically, with
no flag required. Failing to write it warns but never fails the run.

To run Pupil in GitHub Actions with one self-updating PR comment, see
[docs/github-action.md](docs/github-action.md). The action is on `main` and ships with the next
release.

Regression sensitivity comes from the `compare` block in `pupil.config.yaml`, shared with
`pupil compare` so both commands agree:

```yaml
compare:
  latencyThresholdPct: 20 # percent; 20 is the default
  latencyThresholdMs: 500 # optional absolute ceiling
  metricThresholds: # optional, any metric Pupil records
    cost_usd: 0.01
    total_tokens: 500
```

`--latency-threshold-ms` and `--latency-threshold-pct` override the config values for one
invocation.

### `--json` output shape

| Field         | Type                                          | Notes                                                                                                                                                                                      |
| ------------- | --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `runId`       | string                                        |                                                                                                                                                                                            |
| `verdict`     | `pass` \| `needs_review` \| `fail` \| `error` | Aggregate run verdict.                                                                                                                                                                     |
| `strict`      | boolean                                       | Echoes whether `--strict` was set.                                                                                                                                                         |
| `summary`     | object                                        | `total`, `passed`, `failed`, `needsReview`, `errors`.                                                                                                                                      |
| `historyPath` | string                                        | Where the run JSON was saved.                                                                                                                                                              |
| `scenarios[]` | array                                         | Sorted by `scenarioId`. Each has `scenarioId`, `scenarioName`, `verdict`, `metrics`, `scores[]`.                                                                                           |
| `baseline`    | object                                        | Absent unless `--baseline` was passed. `{ "status": "not_set" }` when no baseline exists, otherwise `{ "status": "compared", "baseRunId", "hasRegressions", "summary", "regressions[]" }`. |

Turn transcripts and raw driver payloads are deliberately excluded so the shape stays stable as
drivers and evaluators change. Read the full run JSON at `historyPath` when you need them.

## Drivers and targets

Pupil drives an agent through the REST driver, configured in YAML rather than a fixed protocol.

- `iris-http`: preset for IRIS-compatible agents.
- `openai-chat` and `openai-responses`: presets for OpenAI-compatible `/chat/completions` and
  `/responses` endpoints. These are on `main` and ship with the next release. See
  [docs/openai-presets.md](docs/openai-presets.md) and `examples/openai-chat/`.
- Generic REST: request templates, JSONPath extraction and retries on 408, 429 and 5xx.

Testing an agent that calls external backends? See [docs/fixtures.md](docs/fixtures.md) for how to
stub them out during PR-time evaluation.

## Architecture

```text
                    pupil CLI
                        |
              Evaluation Engine -- scenarios (YAML)
                        |          history (.pupil/ JSON)
                  REST driver
        +---------------+----------------+
        |               |                |
   openai-chat    openai-responses    iris-http
        +---------------+----------------+
                        |  HTTP
                  Your AI agent
                        |
                Langfuse traces --> read back for tool calls, cost, tokens
```

Pupil runs scenarios and scores the results. One generic REST driver talks to the agent over HTTP,
with presets for OpenAI-compatible endpoints and IRIS. Traces come from Langfuse through a
`TraceSource` interface. Other drivers and trace backends are not shipped.

## Example workflow

1. Write a scenario: a message, and what must be true of the reply.
2. `pupil run` drives the agent, collects trace evidence and scores every check.
3. The run is saved to `.pupil/` as JSON.
4. `pupil compare` (or `pupil run --baseline`) diffs it against a baseline run.
5. In CI, the exit code and a PR comment tell you whether the change is safe to merge.
6. `pupil observe` applies the same invariants to production traces on a schedule.

## Observing production

`pupil observe <population>` evaluates repo-level invariants against a population of production
traces, with the same definitions and baseline as `pupil run`. Traces are read through a
`TraceSource`; Langfuse is the one implemented today. Pupil sends a `traceparent` header so a run
can be matched to its trace. Pupil reads the observability you already have and does not replace
it.

## For coding agents

- `--json` on `run` and `observe` prints a stable, machine-readable result.
- Exit codes: 0 pass, 1 failure or regression, 2 refused comparison.
- JSON Schemas for run results and comparisons are in [`schemas/`](schemas/).
- History is plain files, so an agent can read it and a diff can review it.

## CLI reference

| Command                                                | What it does                                                   |
| ------------------------------------------------------ | -------------------------------------------------------------- |
| `pupil validate <file>`                                | Validate one YAML scenario file.                               |
| `pupil discover <path>`                                | Recursively discover and validate YAML scenarios.              |
| `pupil run [path]`                                     | Run one scenario file or a directory of scenarios.             |
| `pupil pin <runId\|traceId>`                           | Turn a run or production trace into a scenario file to review. |
| `pupil observe <pop>`                                  | Evaluate invariants against a population of production traces. |
| `pupil list`                                           | List saved runs from JSON history.                             |
| `pupil flaky`                                          | Show per-scenario flake rates and flag quarantine candidates.  |
| `pupil report <runId>`                                 | Print a report for one saved run.                              |
| `pupil baseline [id]`                                  | Show or set the baseline run id.                               |
| `pupil score <runId> <scenario> <criterion> <verdict>` | Apply a manual score to a saved result.                        |
| `pupil compare <base> <current>`                       | Compare two stored runs for regressions.                       |
| `pupil mock-agent`                                     | Start an IRIS-compatible mock HTTP agent.                      |

Run `pupil <command> --help` for every option.

## Roadmap

Everything here is planned. Dates are targets, not promises.

**Now (to late January 2027)**

- Time the quickstart: `pupil init` and [docs/quickstart.md](docs/quickstart.md) are shipped, but
  the 15-minute target has not been measured with a new engineer.
- Dataset scenarios and `pupil pin`.
- An MCP server (`pupil mcp`), stable error codes and a Claude Code / Codex skill.
- The first npm release and a published GitHub Action.

**Next (to late March 2027)**

- `pupil lineage` and persistent CI history.
- Drift detection and `pupil watch`.
- An HTML report, a public-safe PR summary and a trace-wait option.
- A simulated user.
- A driver registry and a second `TraceSource` (OTLP).
- `--budget-usd` cost guardrails and `pupil judge calibrate`.
- `pupil replay`, first part.

**Later**, only when a design partner asks: replay proxy and cassettes, synthetic answers, policy
rules and prebuilt binaries.

### Non-goals

- Red-teaming, a trace store, or a hosted platform. Compose with tools built for those.
- A hosted dashboard. Pupil stays local and git-friendly.
- General traffic-interception infrastructure ahead of demand.

## Docs

- [docs/github-action.md](docs/github-action.md): run Pupil in GitHub Actions.
- [docs/openai-presets.md](docs/openai-presets.md): OpenAI-compatible presets.
- [docs/datasets-and-pin.md](docs/datasets-and-pin.md): dataset scenarios and `pupil pin`.
- [docs/fixtures.md](docs/fixtures.md): stub external backends.
- [docs/product-direction.md](docs/product-direction.md): product direction and what is next.
- [docs/quickstart.md](docs/quickstart.md): from install to a gated pull request.
- [CHANGELOG.md](CHANGELOG.md) and [RELEASING.md](docs/RELEASING.md).

## Development

```bash
npm ci
npm run check   # prettier, typecheck, schema check, build and tests
```

## License

MIT. See [LICENSE](LICENSE).

Pupil was originally developed as part of the IRIS ecosystem and works with any AI agent
framework.
