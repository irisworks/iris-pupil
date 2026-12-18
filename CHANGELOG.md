# Changelog

All notable changes to `@irisworks/pupil` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project follows
[Semantic Versioning](https://semver.org/). Result and diff document shapes carry their own
`schemaVersion` (see `schemas/schema-history.json`), which moves independently of the package
version.

## [Unreleased]

### Added

- Dataset-driven scenarios (IRIS-253): a `dataset:` block (CSV or JSONL, `idColumn` optional) generates
  one scenario per row, with `{{column}}` templating into turns, assertions and other fields. Ids are
  `<id>/<row key>` (the `idColumn` value or a short content hash), so baselines survive reordering.
  Empty datasets, missing columns, duplicate ids and ragged rows fail at load time. `pupil validate`
  lists the generated scenarios. New `loadScenarioFileAll`; `loadScenarioFile` rejects dataset files.
- `pupil pin <runId|traceId> --out evals/x.yaml`: writes a scenario from a recorded run or a production
  trace, with user turns filled in, assertion stubs as comments, `expect.manual` so it stays at
  `needs_review` until reviewed, and best-effort redaction of secrets and PII (`--no-redact` to
  disable). `TraceRecord` gains an optional `conversation` (user turns and reply) read from the trace
  input and output; it is never written into run results, so no result schema changed.

## [0.4.0] - 2026-12-16

First published release. Everything below was built before publishing; the repository version had
stayed at 0.1.0.

### Added

- `pupil` CLI: `validate`, `discover`, `run`, `list`, `report`, `baseline`, `compare`, `score`,
  `observe`, `mock-agent`.
- YAML scenario schema and loader; IRIS-compatible mock HTTP agent for local tests.
- Generic REST driver with a template engine and the `iris-http` preset; driver precedence of
  config < scenario < CLI flags.
- Scenario runner with text, jsonpath, tool (`tool_called`, `tool_not_called`, `tool_call_count`,
  `tool_order`, `tool_args`) assertions and metric thresholds.
- Langfuse trace enrichment (cost, tokens, tool calls) with `traceparent` correlation and a
  session-poll fallback; pluggable `TraceSource`.
- JSON run history, baselines, regression comparison and target-identity checks (`compare` exit
  code 2 on a hard mismatch).
- CI gating: `--baseline`, `--strict`, `--json`, `--junit`, `--require-trace`, and a
  `$GITHUB_STEP_SUMMARY` report.
- Config profiles (`--profile`) and `${VAR}` / `${VAR:-default}` resolution.
- Manual scoring.
- LLM judge (`expect.judge`) through an OpenAI-compatible endpoint, with a forced tool call and
  per-scenario rubric.
- Seeded conversation state (`replay`, `fork`, `inject`).
- Invariants (scenario and repo-level) and `pupil observe` for evaluating them over production
  traces.
- Versioned result and diff JSON schemas under `schemas/` (IRIS-278).
- `--repeat N` with pass-rate gating (IRIS-252) and flake tracking and quarantine (IRIS-287).
- `pupil --version` prints the version and the commit the build came from, e.g.
  `0.4.0 (commit 1a2b3c4d5e6f)`; `unknown` when the build had no commit to embed.
- Release workflow (`.github/workflows/release.yml`) that publishes to npm with provenance on a
  `v*` tag after `npm run check`, and `docs/RELEASING.md` with the two-week release steps.
- `pupil init [dir]`: scaffolds `pupil.config.yaml`, `evals/hello.yaml` and a GitHub Actions workflow using the Pupil Action. It never overwrites an existing file without `--force` (and writes nothing if any file is taken); `--preset`, `--base-url`, `--api-key-env` and `--no-ci` tailor it. Only env var names are written, never keys. `docs/quickstart.md` walks from install to a green run on your own agent (IRIS-285).
- `openai-chat` and `openai-responses` driver presets for OpenAI-compatible `/chat/completions` and `/responses` endpoints, with driver-held message history (`conversationState: history` on the REST driver), `OPENAI_API_KEY`-style bearer auth by env var name, a mock-agent `/v1` surface and `examples/openai-chat/`. `RestDriverConfig.createConversation` is now optional at the type level (still required unless `conversationState` is set). See `docs/openai-presets.md` (IRIS-286).
- `action.yml`: a composite GitHub Action wrapping `pupil run --baseline --junit` with an updatable PR comment (counts and verdicts only), an artifact upload and `pupil run`'s exit code as pass/fail. See `docs/github-action.md` (IRIS-284).

### Changed

- `examples/scenarios/iris-basic.yaml` no longer requires manual scoring, so it ends `pass` instead of `needs_review` against the mock agent. The README now describes only shipped drivers and its sample scenario passes schema validation, which a test checks (IRIS-285).

[Unreleased]: https://github.com/irisworks/iris-pupil/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/irisworks/iris-pupil/releases/tag/v0.4.0
