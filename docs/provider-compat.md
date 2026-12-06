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

## OpenAI model families

A family matches itself and names that continue with `-`, `:` or `@`, so
`gpt-5` covers `gpt-5-mini` but not `gpt-5.1`. The longest match wins.

| Families | Supported efforts |
| --- | --- |
| `gpt-3.5`, `gpt-4`, `gpt-4o`, `gpt-4.1`, `gpt-4.5`, `chatgpt-4o`, `gpt-5-chat`, `o1-mini`, `o1-preview` | no reasoning |
| `o1`, `o3`, `o4-mini`, `gpt-5-codex`, `gpt-5.1-codex` | low, medium, high |
| `gpt-5` | minimal, low, medium, high |
| `gpt-5-pro` | high |
| `gpt-5.1` | none, low, medium, high |
| `gpt-5.1-codex-max`, `gpt-5.2-codex`, `gpt-5.3-codex` | low, medium, high, xhigh |
| `gpt-5.2`, `gpt-5.4` | none, low, medium, high, xhigh |
| `gpt-5.2-pro`, `gpt-5.4-pro` | medium, high, xhigh |

Ollama: `llama2`, `llama3` to `llama3.3`, `gemma2`, `gemma3` and `qwen2.5` have
no reasoning; `gpt-oss` accepts low, medium, high; other models are assumed to
accept none, low, medium, high.

## Conversion rules (openai and ollama)

- A supported value is sent as is.
- Otherwise the nearest supported value is used, preferring the higher one on a
  tie: `none` becomes the lowest level, `max` becomes `xhigh` or `high`.
- Models without reasoning, and unrecognized values for a known set, send
  nothing.
- An unlisted OpenAI model keeps the value, except that `max` becomes `xhigh`.
- An omitted effort stays omitted.

## Resend after a 400

The request is resent at most once, only for HTTP 400 and therefore before any
streaming, when the error is one of:

| Error | Change |
| --- | --- |
| `Unsupported value: 'reasoning_effort' ... Supported values are: ...` or Ollama `invalid reasoning value` | nearest listed value |
| `unsupported_parameter`, `unsupported_value`, `Unrecognized request argument supplied` | remove that tuning parameter; swap `max_tokens` and `max_completion_tokens` instead of removing a limit |
| Ollama `does not support thinking` | remove the reasoning fields |

Only parameters that were actually sent are changed. `model`, `messages`,
`tools` and other content fields are never touched. What was learned is kept in
memory per `(baseUrl, model)` and applied to later requests, including generic
upstreams. Direct callers of `rewriteBody` send their own requests, so they get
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
