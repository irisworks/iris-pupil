# OpenAI-compatible driver presets

Most agents expose an OpenAI-compatible endpoint. Two presets over the generic REST driver cover
it, so a scenario needs only `preset:` and a base URL.

| Preset             | Request                           | Reply read from                |
| ------------------ | --------------------------------- | ------------------------------ |
| `openai-chat`      | `POST {baseUrl}/chat/completions` | `$.choices[0].message.content` |
| `openai-responses` | `POST {baseUrl}/responses`        | `$.output[0].content[0].text`  |

```yaml
driver:
  type: rest
  preset: openai-chat
  config:
    baseUrl: https://api.openai.com/v1
```

## Config (`driver.config`)

- `baseUrl` (required): the API root including the version prefix, e.g. `https://api.openai.com/v1`
  or `http://localhost:11434/v1` for Ollama. The preset appends `/chat/completions` or `/responses`.
- `model`: sent as `model`. Defaults to `gpt-4o-mini`; servers that host one model usually ignore it.
- `systemPrompt`: optional. For `openai-chat` it is the first message of every conversation; for
  `openai-responses` it is sent as `instructions`.
- `apiKeyEnv`: the **name** of the env var holding the key (default `OPENAI_API_KEY`). It is sent as
  `Authorization: Bearer <value>`; with the variable unset or empty no auth header is sent, which
  suits local servers. The name must end in `_API_KEY`, `_KEY` or `_TOKEN`, and a key is never sent
  over plain `http://` except to `localhost`, `127.0.0.1` or `[::1]`; both are errors, not warnings.
  Never put a key in a scenario or config file (a literal `bearerToken` option exists for parity with
  `iris-http` but is not recommended).
- `timeoutMs` (default 60000), `retries` (default 1), `headers`, `retryStatusCodes`, and an
  `overrides` block that is deep-merged over the preset (e.g. `overrides.send.body.temperature: 0`).

Because `driver.config` resolves project config < scenario < CLI flags like every preset, a project
can set `baseUrl` once in `pupil.config.yaml` (`driver.preset: openai-chat`, `driver.config.baseUrl`).

## History handling

Both endpoints are stateless, so the **driver** holds the conversation. It keeps the transcript per
conversation and re-sends all of it each turn (`messages` for chat, `input` for responses). A turn
is recorded only after a successful reply, so a retried failure leaves no dangling user message.
No session request is made on create or close; closing a conversation discards its transcript.
`seed.strategy` `replay`, `fork` and `inject` all work (fork copies the transcript; inject builds it
from the seed turns), and the system prompt is kept in injected conversations.

The Responses variant sends the transcript in `input` instead of chaining `previous_response_id`,
so it needs no server-side state. Models that emit a reasoning item before the message put the text
at a later `output` index; override `send.extract.reply` through `overrides` for those.

Tool calls are not visible in either response shape, so tool assertions need trace evidence
(Langfuse) as with any other black-box target.

## Trying it locally

`pupil mock-agent` also serves `/v1/chat/completions` and `/v1/responses`, echoing the last user
message and the number of user turns it saw:

```bash
node dist/cli/index.js mock-agent --port 5050
node dist/cli/index.js run examples/openai-chat
```

The mock agent enforces bearer auth when `IRIS_API_TOKEN` is set in its environment; the OpenAI
presets send `OPENAI_API_KEY` (or nothing), so unset `IRIS_API_TOKEN` for this walkthrough.

## Security note: scenarios are trusted input

Scenario files are trusted input. A scenario can name any environment variable as the bearer key
through `driver.config.apiKeyEnv`, and the value is sent to the scenario's `baseUrl`. CI must
therefore not run scenarios from untrusted forks (or other untrusted sources) with secrets
exposed to the job.
