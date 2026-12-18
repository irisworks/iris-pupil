# Dataset scenarios and `pupil pin`

Both are author-time tools. The output is a readable scenario a person owns and edits. For replaying
a frozen sample of real traffic wholesale, see `pupil replay` (IRIS-248); it shares the
trace-to-turns extraction in `src/trace/turns.ts`.

## Dataset-driven scenarios

Add a `dataset:` block to a scenario file. Pupil generates one scenario per row.

```yaml
id: refund-questions
name: "Refund question: {{id}}"
dataset:
  path: refund-questions.jsonl # relative to this file; .csv, .jsonl, .ndjson
  idColumn: id # optional
turns:
  - user: "{{question}}"
    expect:
      - type: contains
        value: "{{mustMention}}"
```

- **Formats.** CSV (header row, RFC 4180 quoting) or JSONL (one JSON object per line). The format is
  inferred from the extension; set `dataset.format: csv | jsonl` to override.
- **Row to turns.** The row-to-turns mapping is the scenario's own `turns` (or `input`) with
  `{{column}}` placeholders. Placeholders are replaced everywhere in the file except `id`, `driver`
  and `dataset`: user turns, assertions, thresholds, `name`, `description`, `tags`, `metadata`. A
  placeholder is `{{name}}` or `{{a.b}}` (nested JSONL key). A string that is only a placeholder keeps
  the JSON type of the value (`equals: "{{count}}"` becomes a number for a JSONL number); inside a
  longer string, values are rendered as text.
- **Ids.** Each generated scenario is `<id>/<key>`. The key is the `idColumn` value when set,
  otherwise the first 8 hex characters of a SHA-256 over the row's canonical JSON (keys sorted).
  Reordering or inserting rows never renames the others. Editing a row gives it a new id, so its
  baseline starts over. Use `idColumn` when you want to edit rows and keep their history.
- **Validation (all errors, before anything runs).** Empty dataset; a column referenced by a
  placeholder that a row lacks (names the row and column); duplicate ids (identical rows, or a repeated
  `idColumn` value); ragged CSV rows; invalid JSONL lines; a template that references no column; an
  unknown file format or unreadable file.
- `pupil validate <file>` lists every generated id. Each scenario's `metadata.dataset` records the
  dataset path and row key.
- **Limits and trust.** `dataset.path` must resolve (after symlinks) inside the scenario file's directory or the working directory. A dataset over 10,000 rows or 50 MB is refused. CSV quoting must be well formed: a stray quote or text after a closing quote is an error, and blank lines are skipped (quote `""` to keep an empty value in a single-column file). JSONL parse errors name the line, never its content.
- `pupil pin` redacts turns, the observed reply, failure reasons, tool names and the trace URL. Run, trace and scenario ids are copied verbatim.
- Every row is a full scenario run, so dataset size multiplies cost. Use tags and path arguments to
  select what to run.

Example: `examples/datasets/refund-questions.yaml`.

## `pupil pin <runId|traceId>`

Turns a conversation into a scenario file.

```bash
pupil pin 3f2a9c1e-... --out evals/pinned/late-refund.yaml        # a recorded run
pupil pin 4bf92f3577b34da6a3ce929d0e0e4736 --out evals/pinned/x.yaml  # a production trace
```

- **Run id.** Reads the run from history (`--history-dir`). It pins the run's only failing scenario,
  the only scenario, or the one named by `--scenario <id>`. Seed turns are left out. Failing scores
  are listed in the file as comments.
- **Trace id.** Looks the trace up through the configured trace backend (Langfuse). The user turns
  come from the trace `input` (a string, `{text|message|user|input|query|prompt|question|content}`,
  or chat messages). If the input is not readable the command says so and writes nothing. A recorded
  run wins when an id could be either; force one with `--from run|trace`.
- **The file asserts nothing.** It carries the user turns and `expect.manual.required: true`, so
  `pupil run` ends at `needs_review` until you replace the commented `TODO(pin)` stubs (observed
  reply, tool calls) with assertions you have read. A pin never passes by itself.
- **Redaction (on by default).** Emails, phone numbers, card numbers (Luhn-checked), US SSNs, bearer
  tokens, JWTs, common API key shapes, private keys and `password=`/`token=` style values are replaced
  with `[REDACTED_<KIND>]`, and a count is printed. This is best effort, not a PII guarantee: read the
  file before committing it. `--no-redact` turns it off.
- `--out` refuses to overwrite unless `--force`. Without `--out` the YAML goes to stdout.
- The pinned scenario has no `driver` block; it uses the project's `driver` from `pupil.config.yaml`.
