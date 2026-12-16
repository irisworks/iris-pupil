# Pupil

**The agent gate you can trust.**

Pupil is an open source CLI that runs repeatable checks against an AI agent and fails your
pipeline when a change makes the agent worse. It drives the agent through its public interface, so
it works with any framework, and it reads the traces you already collect instead of asking you to
instrument anything.

Green should mean something specific and true. When a check cannot be run, Pupil says so rather
than counting it as a pass.

---

## Try it in a minute

```bash
npm install --global @irisworks/pupil@0.4.0
pupil init                         # pupil.config.yaml, evals/hello.yaml, a CI workflow
pupil mock-agent --port 5050 &     # a local stand-in agent
pupil run
```

```text
START hello
PASS hello
Run <uuid>: pass (1/1 passed, 0 errors)
```

Then point it at your own agent and gate your pull requests: [docs/quickstart.md](docs/quickstart.md)
(a target of 15 minutes; it has not yet been timed with a new engineer).

---

## Why Pupil?

Building an AI agent is easy. Knowing it still works after today's change is hard. A prompt edit, a
model swap or a new tool can break a flow that worked yesterday, and nothing turns red.

Pupil answers the questions a team ends up asking:

- Did this change break a scenario that used to pass?
- Is the agent taking more turns, or making more tool calls, than before?
- Which tool did it stop calling?
- Did latency or cost move past what we accept?
- Is production traffic still within the rules we test against?

---

## Principles

- **Framework agnostic.** Test any agent that speaks HTTP.
- **Black-box by default.** Evaluate through the public interface, like a user would.
- **Regression first.** The core job is noticing that something which worked stopped working.
- **Observability friendly.** Reads Langfuse traces for tool calls, cost and tokens rather than
  replacing your tracing.
- **No backend, no account.** Scenarios are YAML in your repo; run history is JSON in `.pupil/`.

---

## What Pupil evaluates

| Check                                | Source of evidence                                   |
| ------------------------------------ | ---------------------------------------------------- |
| Reply text and JSON fields           | The agent's response                                 |
| Latency, turns                       | Measured by Pupil                                    |
| Tool calls, order and arguments      | Langfuse traces (skipped, loudly, when unavailable)  |
| Cost and tokens                      | Langfuse traces                                      |
| Open-ended qualities (tone, policy)  | An optional LLM judge you configure                  |
| Rules that hold for any conversation | `invariants:`, also evaluated over production traces |
| Flakiness of nondeterministic agents | `repeat:` with a pass rate; `pupil flaky`            |
| Change from a known-good run         | `pupil compare` and `pupil run --baseline`           |

---

## Architecture

```text
                    pupil CLI
                        │
              Evaluation Engine ── scenarios (YAML)
                        │          history (.pupil/ JSON)
                  REST driver
        ┌───────────────┼────────────────┐
        │               │                │
   openai-chat    openai-responses    iris-http
        └───────────────┼────────────────┘
                        │  HTTP
                  Your AI agent
                        │
                Langfuse traces ──► read back for tool calls, cost, tokens
```

Pupil orchestrates scenarios and scores outcomes. The agent is driven over HTTP by one generic REST
driver with presets for OpenAI-compatible endpoints and IRIS; anything else is configured as request
templates. Traces come from Langfuse through a `TraceSource` interface. Other transports and trace
backends are not shipped.

---

## Example workflow

1. Write a scenario: a message, and what must be true of the reply.
2. `pupil run` drives the agent, collects trace evidence and scores every check.
3. The run is saved to `.pupil/` as JSON.
4. `pupil compare` (or `pupil run --baseline`) diffs it against a baseline run.
5. In CI, the exit code and a PR comment tell you whether the change is safe to merge.
6. `pupil observe` applies the same invariants to production traces on a schedule.

---

## Example scenario

```yaml
id: refund-window
name: Agent states the refund window
input: How long do I have to return an item?
expect:
  assertions:
    - type: contains
      target: response.text
      value: 30 days
  thresholds:
    - metric: latency_ms
      max: 30000
```

<!-- scenario-sample-end -->

`pupil init` writes a smaller version of this, plus the config that says which agent to drive. See
[`examples/scenarios`](examples/scenarios) for multi-turn, tool-assertion, judge and invariant
examples.

---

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

When `$GITHUB_STEP_SUMMARY` is set, Pupil appends a markdown verdict table to it automatically — no
flag required. Failing to write it warns but never fails the run.

To run Pupil in GitHub Actions with one self-updating PR comment, see [docs/github-action.md](docs/github-action.md).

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

---

## Install and versions

```bash
npm install --global @irisworks/pupil@0.4.0
pupil --version   # 0.4.0 (commit 1a2b3c4d5e6f)
```

`pupil --version` prints the package version and the commit the build came from (`unknown` if the
build had no commit to embed), so a result can be tied to the build that produced it. In CI, pin an
exact version rather than `latest`; see [RELEASING.md](RELEASING.md) for pinning, the two-week
release cadence and the release steps, and [CHANGELOG.md](CHANGELOG.md) for what changed.

## Integrations

Shipped:

- IRIS (`iris-http` preset)
- OpenAI-compatible endpoints (`openai-chat`, `openai-responses`), see
  [docs/openai-presets.md](docs/openai-presets.md)
- Any other HTTP API, through the generic REST driver
- Langfuse, for trace evidence and `pupil observe`
- GitHub Actions, see [docs/github-action.md](docs/github-action.md)

Testing an agent that calls external backends? See [`docs/fixtures.md`](docs/fixtures.md) for how
to stub them out during PR-time evaluation.

Not shipped: other drivers (chat platforms, MCP), other trace backends, a hosted service. Product
direction and what is next: [docs/product-direction.md](docs/product-direction.md).

---

## Origin

Pupil was developed as part of the **IRIS** ecosystem and is designed to work with any agent.
