# Chat parameter compatibility

`src/provider-compat.ts` adapts chat completion parameters just before the HTTP
request. It is used by `streamChatCompletion` (and therefore typed room chat)
and by the room relay (`roomOaiUpstream`, both the tunnel and its `rewriteBody`).
Wire v1 and the consumer/provider services carry the effort string unchanged.

The provider behavior below is a snapshot used to build the adapter. It has not
been verified against live OpenAI or Ollama servers; use the
[live check](#live-check) to confirm it.

## Upstream kind

| Kind | Detected from `baseUrl` |
| --- | --- |
| `openai` | host `api.openai.com` or `*.api.openai.com` |
| `ollama` | port `11434`, or host `ollama.com` |
| `generic` | anything else, including proxies and Azure |

Set `providerKind` in the `streamChatCompletion` config (or `adaptChatRequest`
context) to override, for example for Ollama on another port. The shared LLM
config has no such field, so room relays always use detection.

## Differences

| | OpenAI | Ollama `/v1` | generic |
| --- | --- | --- | --- |
| `reasoning_effort` | per model, from `none`, `minimal`, `low`, `medium`, `high`, `xhigh` | `none`, `low`, `medium`, `high` | unchanged |
| Models without reasoning | field is rejected, so it is omitted | omitted for listed families | unchanged |
| `think` | unknown argument, removed | native `/api/chat` field; translated to `reasoning_effort`, and `think: false` accompanies `none` | unchanged |
| Output limit | listed reasoning models: `max_tokens` becomes `max_completion_tokens` | `max_completion_tokens` becomes `max_tokens` | unchanged |
| `temperature` | reasoning models may accept only the default | accepted | unchanged |
| `tools` / `tool_choice` | model dependent | model dependent | unchanged |

mistai never adds `temperature`. A relayed raw request keeps the caller's value
unless the upstream rejects it (the legacy `rewriteBody` still removes it).
`tools` and `tool_choice` are never removed, because the reply would silently
lose the requested behavior; the upstream error is returned instead.
The Responses API (`/responses`) is not adapted.

## Supported efforts per model: `src/reasoning-efforts.json`

The values each provider and model family accepts are data, kept in one file:
`src/reasoning-efforts.json` (published as
`@tik-choco/mistai/reasoning-efforts.json`). mistai reads it at runtime, and
mistl (`src/agent/llm.rs`) should read the same file, for example with
`include_str!` and `serde_json`, instead of keeping its own table. Edit the
file, not the code, to add or change a model.

- `ladder`: all known values from lowest to highest, used to find the nearest.
- `match`: a family matches itself and names that continue with one of
  `suffixSeparators` (`-`, `:`, `@`), after `stripPrefix` (`ft:`) is removed. So
  `gpt-5` covers `gpt-5-mini` but not `gpt-5.1`. The longest family wins.
- `providers.<kind>.models`: family to supported efforts; `[]` = no reasoning.
- `providers.<kind>.unlisted`: for a model that matches no family. `efforts` is
  the assumed set (`null` = send as is, let the upstream decide); `alias` maps
  values the provider never accepts (OpenAI: `max` becomes `xhigh`).
- `examples`: input and expected output (`null` = omitted). Both
  implementations should pass all of them.

The `generic` kind has no entry: its requests are passed through.

## Conversion rules (openai and ollama)

- A supported value is sent as is.
- Otherwise the nearest supported value is used, preferring the higher one on a
  tie: `none` becomes the lowest level, `max` becomes `xhigh` or `high`.
- Models without reasoning, and unrecognized values for a known set, send
  nothing.
- An unlisted OpenAI model keeps the value, except for the table's `alias`
  (`max` becomes `xhigh`).
- Three cases are kept apart. An omitted effort stays omitted (and no `think`
  appears). An explicit `none` is sent only where the model lists it, otherwise
  it becomes the lowest listed value, or is dropped for a model without
  reasoning. An explicit `low` or any other listed value is sent as is.

## Resend after a 400

The request is resent at most once, only for HTTP 400 and therefore before any
streaming, when the error is one of:

| Error | Change |
| --- | --- |
| `Unsupported value: 'reasoning_effort' ... Supported values are: ...` or Ollama `invalid reasoning value` | nearest listed value |
| `unsupported_parameter`, `unsupported_value`, `Unrecognized request argument supplied` | remove that tuning parameter; swap `max_tokens` and `max_completion_tokens` instead of removing a limit |
| Ollama `does not support thinking` | remove the reasoning fields |

Only parameters that were actually sent are changed. `model`, `messages`,
`tools` and other content fields are never touched. What the error taught is
kept in memory per `(baseUrl, model)` and applied to later requests, including
generic upstreams, but only after the resend succeeded. If the resend fails
(another 400, a server error or a network error), nothing is recorded and the
next request starts from the table again. Direct callers of `rewriteBody` send their own requests, so they get
the conversion but not the resend.

## Live check

Requires network access. The API key is read from the environment only.

```sh
npm run build
OPENAI_API_KEY=... OPENAI_MODEL=gpt-5.3-codex node scripts/check-chat-compat.mjs
OLLAMA_MODEL=qwen3 OLLAMA_BASE_URL=http://localhost:11434/v1 node scripts/check-chat-compat.mjs
```

For each effort the script prints the parameters of every attempt and the HTTP
status. Also run it with a non-reasoning model (`gpt-4o-mini`, `llama3.2`). On
Ollama, confirm that `none` really stops thinking by checking the server log or
response latency.
