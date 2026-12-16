# Pupil GitHub Action

A composite Action at the repository root wraps `pupil run --baseline --junit`, keeps **one** pull
request comment up to date, uploads the results as an artifact, and fails the job exactly when
`pupil run` does.

```yaml
- uses: irisworks/iris-pupil@<ref> # pin a tag or commit SHA
  with:
    version: "0.4.0" # required: exact @irisworks/pupil version from npm
```

`version` is required and must be an exact version (`0.4.0`, `0.5.0-rc.1`). Ranges, dist-tags and
`latest` are rejected so a pipeline never changes underneath you. The version must include the PR
comment helper (`dist/action/postComment.js`); older versions run but skip the comment with a
warning.

## Example workflow

```yaml
name: Pupil
on:
  pull_request:

permissions:
  contents: read
  pull-requests: write # lets the Action create/update its comment

jobs:
  pupil:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - uses: irisworks/iris-pupil@<ref>
        with:
          version: "0.4.0"
          scenarios: evals/flows
          github-token: ${{ github.token }} # the default; shown for clarity
        env:
          # Whatever your scenarios' driver/config reference, via repository secrets:
          AGENT_API_KEY: ${{ secrets.AGENT_API_KEY }}
```

## Inputs

| Input               | Default               | Meaning                                                                                  |
| ------------------- | --------------------- | ---------------------------------------------------------------------------------------- |
| `version`           | — (**required**)      | Exact `@irisworks/pupil` version to install.                                             |
| `scenarios`         | empty                 | Scenario file/dir for `pupil run`; empty uses the config's `scenarios`.                  |
| `config`, `profile` | empty                 | `--config` / `--profile`.                                                                |
| `baseline`          | `true`                | `--baseline`: compare with the committed `.pupil/baseline`. Missing baseline warns only. |
| `strict`            | `false`               | `--strict`: also fail on `needs_review`.                                                 |
| `extra-args`        | empty                 | Extra `pupil run` flags split on whitespace, e.g. `--require-trace --repeat 3`.          |
| `working-directory` | `.`                   | Where `pupil.config.yaml` and `.pupil/` live.                                            |
| `comment`           | `true`                | Post/update the PR comment.                                                              |
| `comment-key`       | empty                 | One comment per key, when several jobs run Pupil on one PR.                              |
| `comment-author`    | `github-actions[bot]` | Login that owns the comment. Set to your app's login (`my-app[bot]`) with an app token.  |
| `github-token`      | `${{ github.token }}` | Token for the comment. Use the default or an app/bot token, not a PAT (see below).       |
| `artifact-name`     | `pupil-results`       | Artifact holding `pupil-result.json` (`pupil run --json`) and `junit.xml`.               |

Outputs: `exit-code` (of `pupil run`) and `result-path`.

## The pull request comment

The first line of the comment is a hidden marker, `<!-- pupil-action:comment -->` (suffixed with
`:<comment-key>` when set). On each push the Action lists the PR's comments, finds the one whose
body starts with the marker **and** was written by the `comment-author` bot account, and edits it; if none exists it
creates it. A person pasting the marker into their own comment is therefore ignored. Because only
bot-authored comments are matched, `github-token` must be the default `${{ github.token }}` or a
GitHub App/bot token; a personal access token posts as a user, the comment is never found again, and
a new one is created on every push.

The comment is rendered from an allow-listed summary: counts, verdicts, scenario ids, pass-rate
counts for repeated scenarios, quarantined scenarios (listed, but they do not gate), regressed
scenario ids and the number of skipped tool assertions. Reply text, conversation content, tool
arguments, score reasons, metrics and scenario names never reach it, whatever the run JSON holds.
Scenario ids are reduced to `A-Za-z0-9._:/-` so they cannot inject markdown or mentions.

The renderer is intentionally minimal. `src/action/summary.ts` (`toPublicSummary`) is the single
place that decides what is public; IRIS-274 can replace it and keep the `PublicSummary` contract
that `renderComment` consumes.

### Forks and read-only tokens

On `pull_request` runs from forks the token is read-only. The Action detects that (and any
401/403/404 from the comments API) and **skips the comment with a notice** instead of failing; any
other comment-side error becomes a warning. The check's result always comes from `pupil run`'s exit
code. Do not switch to `pull_request_target` just to get a writable token: that would run a fork's
code with write access.

## Baseline

The Action uses the baseline already committed to the repository. `.pupil/` is git-ignored by
default, so commit the pointer and the run it names explicitly:

```bash
pupil baseline <runId>
git add -f .pupil/baseline .pupil/runs/<runId>.json
```

Nothing is persisted between workflow runs by the Action itself.

## Artifact and exit code

`pupil-result.json` is the `pupil run --json` document (no turn transcripts or raw driver payloads),
but it does include score reasons and per-attempt failure reasons, which can quote agent output.
It is uploaded with `actions/upload-artifact` even when the run fails. Artifacts are readable by anyone
who can read the repository, so keep that in mind for private agent output. The Action's final step
exits with `pupil run`'s exit code, so the job is red exactly when Pupil says so.
