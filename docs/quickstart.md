# Quickstart: a green run on your own agent

Goal: a passing `pupil run` against your agent, and the same check gating your pull requests. The
steps below are sized for about 15 minutes. Each has a rough time and a "you should see" line, so
you know straight away if something is off.

> **Honesty note.** The 15-minute figure is a target, not a measurement. No one has yet timed a new
> engineer working through this page. Steps 1 and 2 are covered by automated tests (`pupil init`
> followed by a run against the bundled mock agent); steps 3 to 5 depend on your agent and your
> repository and are not. If you time it, please tell us how long it took and where you got stuck.

You need Node 20 or newer and a terminal in the repository that holds your agent (or any empty
directory).

## 1. Install (about 2 minutes)

```bash
npm install --global @irisworks/pupil@0.4.0
pupil --version
```

You should see `0.4.0 (commit …)`. To try an unreleased build instead, clone
`irisworks/iris-pupil`, then `npm install && npm run build` and use `node dist/cli/index.js` wherever
this page says `pupil`.

## 2. Scaffold and get a first green run (about 3 minutes)

```bash
pupil init
pupil mock-agent --port 5050 &     # a local stand-in agent, so you can see green before wiring your own
pupil run
```

`pupil init` writes three files and refuses to touch any that already exist (add `--force` to
replace them, `--no-ci` to skip the workflow):

| File                          | What it is                                                           |
| ----------------------------- | -------------------------------------------------------------------- |
| `pupil.config.yaml`           | Which agent to drive and where run history goes.                     |
| `evals/hello.yaml`            | One runnable scenario: send a message, expect any non-empty reply.   |
| `.github/workflows/pupil.yml` | A pull-request check that uses the Pupil GitHub Action (see step 5). |

You should see:

```text
START hello
PASS hello
Saved run: .pupil/runs/<uuid>.json
Run <uuid>: pass (1/1 passed, 0 errors)
```

The exit code is 0. Stop the mock agent with `kill %1`.

## 3. Point it at your agent (about 5 minutes)

Pupil drives your agent the way a user would, over HTTP. Pick the line that matches it:

**An OpenAI-compatible endpoint** (OpenAI, Azure OpenAI, LiteLLM, vLLM, Ollama, most gateways):

```bash
pupil init --force --base-url https://your-agent.example.com/v1 --api-key-env YOUR_AGENT_API_KEY
export YOUR_AGENT_API_KEY=...      # your key, in your shell only
```

**An IRIS agent**:

```bash
pupil init --force --preset iris-http --base-url https://your-iris.example.com
export IRIS_API_TOKEN=...          # your token, in your shell only
```

Only the _name_ of the key's environment variable is ever written to a file. The name must end in
`_API_KEY`, `_KEY` or `_TOKEN`. The base URL is stored as
`baseUrl: ${AGENT_BASE_URL:-<your url>}`, so setting `AGENT_BASE_URL` overrides it for one run
without editing a file. The scaffolding for a local agent works the same way: use
`--base-url http://localhost:8000/v1`.

Then:

```bash
pupil run
```

You should see `PASS hello` and exit code 0. If not:

| You see                                                   | Likely cause                                                                             |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `ERROR hello: REST request timed out after …ms`           | Wrong base URL, or the agent is not running. `curl` the URL to check.                    |
| `ERROR hello: REST request failed with status 401` or 403 | The key variable is unset in this shell, or its name differs from `--api-key-env`.       |
| `ERROR hello: REST request failed with status 404`        | `openai-chat` appends `/chat/completions` to the base URL; include the `/v1` prefix.     |
| `FAIL hello` on the reply assertion                       | The agent answered with an empty string. Run it by hand with the same message.           |
| `refuses to send an API key over plain http`              | Keys are only sent to `https://` URLs or to localhost. Use HTTPS, or unset the key.      |
| Your agent is neither OpenAI-compatible nor IRIS          | Use the generic REST driver (`RestDriverConfig` in `src/driver/index.ts`); no guide yet. |

## 4. Make the check mean something (about 3 minutes)

`hello.yaml` only proves the agent answers. Edit it to assert something your agent must get right,
and keep the latency threshold:

```yaml
id: refund-policy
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

Run `pupil validate evals/refund-policy.yaml` for a quick schema check, then `pupil run`. Keep
assertions to facts that should not change; wording will. Later steps, when you want them: several
turns in one conversation, tool-call assertions and cost limits (they need trace evidence from
Langfuse), `repeat:` with a pass rate for nondeterministic agents, and an LLM judge for qualities text
matching cannot express.

## 5. Gate pull requests (about 2 minutes, plus waiting on CI)

Record this run as the baseline, so later runs are compared against it:

```bash
pupil baseline <runId>            # the id printed by pupil run
git add -f .pupil/baseline .pupil/runs/<runId>.json
git add pupil.config.yaml evals .github
git commit -m "Add Pupil agent checks"
```

`.pupil/` is git-ignored by default, hence `-f`. In the repository settings add:

- a **variable** `AGENT_BASE_URL`, set to a deployment CI can reach (CI cannot see your laptop's
  `localhost`), and
- a **secret** with the same name as your key variable, if the agent needs a key.

Open a pull request. The workflow `pupil init` wrote runs `pupil run --baseline` through the
[Pupil GitHub Action](github-action.md), keeps one comment on the PR with counts and verdicts (never
reply text), and fails the check if a scenario fails or regresses against the baseline. A baseline
that is missing only warns, so the first run can establish one.

The workflow pins `irisworks/iris-pupil@v<version>` and installs the matching `@irisworks/pupil`
version. Both come from the version of the CLI that ran `pupil init`; if you scaffolded with a
build that is not published, edit the two version strings to a published release.

## What a green run does and does not tell you

Green means every assertion and threshold in your scenarios held, on the replies Pupil received.
It does not mean the agent is good: it means the things you wrote down still hold. A skipped check
(for example a tool assertion with no trace evidence) is not a pass; Pupil says so in its output,
and `--require-trace` turns those skips into failures for gates where "could not check" must fail.
