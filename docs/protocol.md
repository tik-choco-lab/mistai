# Protocol and transport

The wire format, the OpenAI tunnel, and how a transport gets injected.

## Roles

- **Consumer** joins a room, collects every `provider_hello` into a provider table, and picks a
  provider per request: filter by required service (`chat` / `tts` / `stt`, plus `tools` for tool-calling chat; a hello without
  `services` counts as chat-only), prefer an exact `models` match when a model is requested
  (falling back to a provider without a model list, sent without a model), pick randomly
  among ties, and optionally fail over once on eligible failures before chat output.
  Strict chat selection excludes unknown/empty lists for named models; authorization
  and request errors never trigger failover. OAI has separate endpoint-specific routing.
- **Provider** joins a room, broadcasts `provider_hello` (with `services` derived from which
  upstream functions are injected), forwards incoming requests to the injected upstream functions
  (`LlmCallFn` / `SynthesizeFn` / `TranscribeFn`), streams the results back in chunks, and rejects
  requests for services it does not offer with an immediate `llm_error` / `voice_error` carrying
  `code: "unsupported_service"`.

## Message reference (v: 1)

| type | direction | contents |
|---|---|---|
| `provider_hello` | provider → all/peer | provider announcement. Optional `models: string[]`, `services: string[]`, `voices: string[]`, `modelInfo: Record<string, ModelInfo>` — all backward-compatible extensions |
| `consumer_hello` | consumer → all/provider | consumer announcement (lets providers classify peers). Providers may throttle replies per peer (mistl: one per 5 s), so consumers repeat it every 2.5 s while a request is waiting for a provider |
| `llm_request` | consumer → provider | `id`, `messages: ChatMessage[]`, optional `model`, `reasoning_effort: string`, `tools: JSON[]`, `tool_choice: string \| object` |
| `llm_response_chunk` | provider → consumer | `id`, `delta`, optional `seq` (0-based, monotonic; absent = legacy arrival order) |
| `llm_response_done` | provider → consumer | `id`, optional `content` (falls back to the consumer's accumulated deltas), optional complete `tool_calls: JSON[]` |
| `llm_error` | provider → consumer | `id`, `message`, optional `code` |
| `raft_message` | consumer ⇔ consumer | opaque scheduler payload (base64 bincode); passed through untouched at this layer |
| `tts_request` | consumer → provider | `id`, `text`, optional `model` / `voice` / `lang` / `speed` / `response_format` / `extra` (JSON object) |
| `tts_response` | provider → consumer | `id`, `seq`, `data` (base64 sub-chunk), `last`, `mime` |
| `stt_request` | consumer → provider | `id`, `seq`, `data`, `last`, `mime`; `model` / `fileName` / `extra` (ordered string pairs) ride on seq 0 |
| `stt_response` | provider → consumer | `id`, `text`, optional `raw: {seq, data, last, contentType}` |
| `voice_error` | provider → consumer | `id`, `message`, optional `code` (shared error for tts/stt) |
| `oai_request` | consumer → provider | `id`, `seq`, `last`, `data` (base64 chunk); `path`/`method`/`contentType` ride on seq 0 |
| `oai_response` | provider → consumer | `id`, `seq`, `last`, `data`; `status`/`contentType` ride on seq 0 |
| `oai_error` | provider → consumer | `id`, `message`, optional `code` |

`decode()` trusts nothing: malformed messages return `null`. Unknown fields are stripped;
`seq` must be a non-negative JS-safe integer, `id` must be a non-empty string, and optional
`oai_response.status` must be an integer in 0–65535. Strict optional strings (including
`model`, `voice`, `fileName`, `content`, OAI metadata, `reasoning_effort`, `oai_error.code`,
and `tool_call_id`) reject the message when present with a non-string value, including `null`.
For `provider_hello.models`, `services` and `voices`, non-arrays are ignored as fields;
non-string and empty-string elements are filtered from arrays. Unknown service names are
preserved. `helloServices()` treats missing/invalid `services` as `["chat"]`, distinct from
an explicit `[]` (no services). Decode itself preserves the omission.

All three error message families keep any string `code`, including unknown future values.
A non-string `llm_error.code` or `voice_error.code` is ignored without losing the error;
a non-string `oai_error.code` rejects the message. Known codes are `unsupported_service`,
`model_not_shared`, `forbidden`, `usage_limit_exceeded`, `unsupported_path`,
`request_rejected`, `request_too_large`. An HTTP upstream error can instead arrive as an
`oai_response` with status and body.

The protocol is wire compatible with the pre-library implementations this was extracted from, so
old and new clients can share a room.

`tts_request.lang` preserves strings (even empty strings); non-strings are ignored.
`tts_request.speed` is an optional finite number in 0.25–4.0;
`response_format` is one of `mp3`, `opus`, `aac`, `flac`, `wav`, `pcm`.
Invalid values drop only that field. Providers forward valid hints upstream;
an omitted speed uses their configured default. If the requested container is
unsupported, providers may return another format and must report its actual
`tts_response.mime`. Consumers trust that MIME type, never the requested format.

`llm_request.reasoning_effort` is an additive v1 extension: `none`, `minimal`,
`low`, `medium`, `high`, `xhigh`, `max`, and unknown strings pass through unchanged.
Providers forward a present value upstream, overriding their own default;
absence uses the default for old consumers. Present non-string effort rejects the
message. Old providers ignore it; response streaming is unchanged.

### Model metadata and service advertisements

`provider_hello.modelInfo` is optional, keyed by model id (1–512 UTF-8 bytes).
Each `ModelInfo` object can contain a `kind` string matching `^[a-z0-9_]{1,32}$`
(open set, e.g. `chat`, `image`, `video`, `music`, `speech`, `3d`) and `metered`
(default false; omitted unless true). Ignore a non-object map, invalid keys and
non-object entries; ignore invalid individual fields while keeping the entry.
Empty maps are omitted on encode. Providers should advertise metadata only for
room-shared models. `mergeModelInfo()` selects the first valid kind in ascending
provider node-id order and ORs the metered flags across providers.

```json
{"v":1,"type":"provider_hello","models":["video-model"],"services":["chat","oai"],"modelInfo":{"video-model":{"kind":"video","metered":true}}}
```

The v1 service names `oai_chat`, `oai_responses`, `oai_completions` indicate support for
the corresponding raw OAI endpoints (including opt-in streaming). `oai_multipart` indicates
multipart upload support; it does not imply streaming. The codec preserves these and future
names, leaving capability negotiation/routing to the tunnel integration.

### Voice extensions

TTS input limits count Unicode code points, not UTF-16 units: the protocol helper
`isTtsTextWithinLimit()` defaults to 4096 (main-compatible); callers may opt into
`MAX_TTS_TEXT_CHARS_DEVELOP` (10000). These limits belong at request admission, not
wire decode, so a provider can return a correlated error. Consumers default to
4096 code points and can opt into up to 10000; providers accept up to 10000.

- `tts_request.extra`: optional JSON object, serialized UTF-8 size ≤ 8 KiB.
  Non-objects (including `null`) or oversized objects reject the message. Omission
  is equivalent to `{}`; empty objects are omitted on encode. Resolved model/input,
  voice, format and speed take precedence upstream, except that object-valued
  `extra.voice` can replace a resolved string voice.
- `stt_request.extra`: optional ordered array of `[name, value]` string pairs,
  ≤ 64 pairs and ≤ 8 KiB serialized UTF-8. Duplicate names are allowed; empty names
  and the exact names `model` and `file` are not. Only seq 0 may contain `extra`.
  Its presence (even `[]`) requests an opaque raw response. Invalid extra rejects
  the message. Audio chunks normally contain up to 9 KiB of raw bytes; the first
  chunk with nonempty extra uses up to 3 KiB to leave room for metadata.
- `stt_response.text` is always required and limited to 1 MiB UTF-8. Optional `raw`
  must contain `seq`, `data` (standard base64), `last` (boolean) and `contentType`
  (1–256 printable ASCII characters, not all spaces). The decoder limits encoded
  `data` to 12 KiB; invalid fields reject the message. `createSttRawAssembler()`
  validates standard base64 independently per chunk, requires contiguous sequences
  from 0 and identical content types, rejects empty non-final chunks and limits
  decoded data to 9 KiB/chunk and 1 MiB total. Its `push(raw)` returns `null` until
  the final chunk, then `{body: Uint8Array, contentType}`; invalid input throws and
  closes the assembler. Use one assembler per correlated request. Old peers may
  still respond with text only; no extra capability is needed beyond `tts`/`stt`.

```json
{"v":1,"type":"tts_request","id":"t1","text":"hello","model":"speech-model","extra":{"instructions":"speak softly","voice":{"id":"speaker"}}}
```

```json
{"v":1,"type":"stt_request","id":"a","seq":0,"data":"AAAA","last":true,"mime":"audio/wav","extra":[["response_format","srt"],["include[]","logprobs"]]}
{"v":1,"type":"stt_response","id":"a","text":"","raw":{"seq":0,"data":"YWJj","last":true,"contentType":"text/plain; charset=utf-8"}}
```

The provider/consumer admission limits (LLM: 256 messages, 1 MiB total UTF-8
content and serialized history calls; TTS response: 32 MiB audio; STT input:
25 MiB audio; voice advertisements: up to 64 entries) are separate from shape
validation. Enforce stream/buffer/concurrency limits at the corresponding service.

## Tool calling (`tools` capability, v1)

Compatible with mistl `main` (`src/ai/protocol.rs:75–114, 241–244, 639–710`).
This is an additive extension, not a new version or an OAI tunnel request.
Plain chat messages retain exactly the same JSON encoding (no new fields).

- A supporting provider explicitly announces `services: ["chat", "tools", ...]`
  in `provider_hello`; mistai providers opt in (`supportsTools: true`). A missing
  `services` field still means chat only. Consumers require the tools capability
  before sending any `tools` or `tool_choice` field, or any message with the
  `tool` role, `tool_calls` or `tool_call_id`. This includes explicitly empty
  arrays and tool history without new tool definitions.
- `ChatMessage.role` accepts `system`, `user`, `assistant`, `tool`.
  `content` always stays a string on the wire (use `""` for assistant-only
  calls; the HTTP adapter converts that to OpenAI `null`). Assistant calls and
  tool responses use the OpenAI `tool_calls` array and `tool_call_id` string.
- Request `tools` and `tool_choice` are OpenAI JSON passed through verbatim.
  The wire decoder checks outer types only: `tools`/`tool_calls` must be arrays,
  `tool_call_id` a string, `tool_choice` a string or non-null object. Explicit
  `null` in these fields or message content is invalid. Invalid tool field types
  reject the entire message, including malformed done messages. The decoder does
  not require a tool message's id or enforce role/field combinations, nor inspect
  the array elements or validate function schemas; the upstream owns those checks.
- **Streaming:** `llm_response_chunk.delta` remains a string (text only), with
  the usual `seq`. Upstream OpenAI SSE `delta.tool_calls` is accumulated by numeric
  `index` (fallback to array position if missing/invalid), with the first nonempty
  id/name and concatenated `function.arguments` fragments. At completion calls
  are sorted by index; nameless entries are dropped and missing ids synthesized
  as `call_<index>`. The complete array, **without `index`**, appears once in
  `llm_response_done.tool_calls`. There is no wire `finish_reason`; a nonempty
  array corresponds to OpenAI `finish_reason: "tool_calls"` (otherwise `stop`).
  Empty arrays are treated as no calls. Text can accompany calls.
- Limits (mistl `src/ai/provider.rs:136–172`, `src/ai/openai.rs:151–237`,
  `src/ai/consumer.rs:698–725`): on tool requests, at most 128 tool definitions,
  at most 256 KiB of serialized `tools` JSON (UTF-8), at most 128 calls per message,
  at most 256 messages and 1 MiB combined UTF-8 content and serialized history
  calls. The provider checks sizes after decode, returning `llm_error` without a
  `code` on overflow, rather than silently discarding the request. For tool-enabled calls the adapter
  bounds upstream call indices to 0–127, total argument bytes to 4 MiB and SSE
  line bytes to 8 MiB; the consumer rejects done calls over 128 entries or 8 MiB
  serialized JSON. For tool requests the consumer also caps text at 8 MiB,
  buffered out-of-order chunks at 1024 and sequence gaps at 1024. A provider
  that has not opted in refuses a tool request with
  `llm_error.code: "unsupported_service"`. There is no tool-specific v1 error
  code; mistl's `tools_unsupported` is an OpenAI HTTP API error, not a wire code.

Example request (OpenAI-shaped tool history):

```json
{"v":1,"type":"llm_request","id":"t1","messages":[{"role":"user","content":"weather?"},{"role":"assistant","content":"","tool_calls":[{"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Tokyo\"}"}}]},{"role":"tool","content":"sunny","tool_call_id":"call_1"}],"tools":[{"type":"function","function":{"name":"get_weather"}}],"tool_choice":"auto"}
```

Example response to a model turn that calls a tool:

```json
{"v":1,"type":"llm_response_done","id":"t1","content":"","tool_calls":[{"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Tokyo\"}"}}]}
```

Typed room chat uses `llm_request` (streaming), including task effort and tool
calls. The separate OAI tunnel supports raw HTTP-shaped requests and media.

## OAI tunnel — OpenAI-compatible HTTP over P2P

`OaiTunnelClient` / `OaiTunnelProvider` proxy policy-approved OpenAI-compatible
HTTP endpoints using the native `oai_*` messages. They preserve status,
content type and body bytes; `request()` remains a UTF-8 text convenience.
The provider uses its own configured upstream credentials and model resolution;
no consumer API key is sent in the wire envelope. A resolver may refuse paths
and models; the optional provider authorization hook also covers job follow-ups.

### OAI endpoint policy

Paths are relative to the provider API base (no `/v1` prefix); methods are
uppercase. This table is tunnel policy, not a promise that every resolver or
upstream supports every endpoint. Explicit model means a nonempty model in the
body (or query/path for motion catalogs), not just a routing hint.

| Method and path | Body | Model | Deadline |
|---|---|---|---|
| GET `/models` | none | — | 120 s |
| POST `/chat/completions` | JSON | optional | 120 s |
| POST `/systemone` | JSON | optional | 120 s |
| POST `/embeddings` | JSON | optional on direct tunnel | 120 s |
| POST `/moderations` | JSON | explicit | 120 s |
| POST `/responses`, `/completions` | JSON | explicit, advertised match required | 120 s |
| POST `/images/generations` | JSON | explicit | 10 min |
| POST `/images/edits` | JSON / multipart | explicit | 10 min |
| POST `/images/variations` | multipart | explicit | 10 min |
| POST `/audio/translations` | multipart | explicit | 120 s |
| POST `/videos`, `/music` | JSON / multipart | explicit | 5 min |
| POST `/3d/generations` | JSON | explicit | 35 min (120 s for `background:true`) |
| POST `/game/act` | JSON | explicit | 120 s |
| POST `/motion/inbetween` | JSON | explicit | 5 min |
| GET `/motion/clips?model=...` | none | explicit query | 5 min |
| GET `/motion/skeletons/{model}` | none | explicit encoded path segment | 5 min |

For each family `F = /videos`, `/music`, or `/3d/generations`:

| Method and path | Purpose | Deadline |
|---|---|---|
| GET `F` | list pinned jobs | 120 s |
| GET `F/{id}` | status | 120 s |
| DELETE `F/{id}` | delete/cancel | 120 s |
| GET `F/{id}/content` | binary content (optional range) | 5 min |

`/health`, `/api/ps`, `/models/{id}`, `/audio/voices` are not tunnel paths.
TTS/STT use native voice messages, not `/audio/speech` or
`/audio/transcriptions` on the tunnel. Game/3D bodies must be JSON over the
room (HTTP relay multipart may be converted to JSON data URLs by the host).
Body caps depend on the endpoint: ordinary JSON 2 MiB, audio translation
multipart 10 MiB, larger media bodies limited by both endpoint policy and the
18 MiB raw tunnel cap. See `oaiRequestMaxBytes()` for exact limits.

### Routing, pinning and compatibility

- `oai` advertises ordinary tunnel support; `oai_chat`, `oai_responses`,
  `oai_completions` advertise their dedicated raw endpoints, and
  `oai_multipart` advertises multipart support. Buffered chat can use legacy
  `oai` peers; SSE cannot. Responses/completions require their dedicated
  service and a matching model, not `network-auto`.
- Filter by service, optional provider ID and requested model. Prefer exact
  matches. If any eligible peer has a known model list and none matches, report
  model not found; fallback to omitted lists is only for unknown catalogs
  (disabled by strict selection). An explicit empty list is known.
  Responses are correlated by request ID **and sending peer**.
- Multipart peers receive the original form with boundary and one explicit
  text `model` field. The provider rewrites that model while preserving other
  parts, duplicates, order and binary data. Legacy JSON conversion is available
  only for image edits, video and music creation; variations and translations
  require `oai_multipart`. An old `oai` advertisement alone cannot guarantee
  support for new paths. Do not blindly retry a creation.
- Successful creation pins `(room, family, job ID)` to the creator peer. The
  provider binds `(family, job ID, requesting peer)` to the resolved upstream.
  Unknown jobs return 404 rather than being searched elsewhere. Video/music IDs
  match `[A-Za-z0-9_-]{1,128}`, 3D IDs `gen3d_` plus 32 lowercase hex digits.
  Provider bindings are in-memory (1024 total, 64/peer, TTL 25 h). Lists merge
  only known bindings, newest first; 3D artifact URLs are rewritten to the
  relative content path. Successful delete/404 clears the matching pin.
- Local missing-model errors can return HTTP 400 (`missing_required_parameter`);
  upstream HTTP errors retain status/body, while protocol failures are
  `oai_error`. Oversized image responses can return 502 (`response_too_large`).

### Buffered binary transport and ranged downloads

The normal transfer base64-encodes the **whole** body, then splits the encoded
string into 12 KiB-character chunks. Reassemble in sequence order before
decoding; maximum 24 MiB base64 characters (18 MiB raw), including binary
responses. A zero-length body still has one chunk. Metadata is taken from the
first seq 0 only; duplicates do not overwrite it. Out-of-order chunks are
allowed; conflicting final sequences are rejected. IDs/path/contentType are
at most 256 UTF-8 bytes, method at most 16. Defaults are POST,
`application/json`, response status 200. Normal sequences are bounded by
2048; provider buffers default to 32 total, 4/peer, 48 MiB encoded characters,
120 s idle expiry.

```json
{"v":1,"type":"oai_response","id":"img1","seq":0,"last":true,"data":"AAEC/w==","status":200,"contentType":"image/png"}
{"v":1,"type":"oai_request","id":"del1","seq":0,"last":true,"data":"","path":"/music/song_1","method":"DELETE"}
```

Content requests can use `range=start-end` (inclusive decimal byte offsets,
at most 8 MiB per window); `variant` is only for videos/music and matches
`[a-z0-9_]{1,32}`. Duplicate or invalid range/variant and unknown content query
fields are rejected. There is no Content-Range header on the wire. For known-length
3D, use `data[0].bytes` and verify each window length; 3D windows may retry
network failures, 5xx or length mismatches. For video/music the first window
is fetched once and never retried: 200 is the whole body, 206 starts a ranged
download, and any other reply (404, 409, 416, 5xx, ...) is the upstream's answer
and surfaces as-is (`OaiDownloadError.response`). Later video/music windows end
on a short 206 or 416 and may retry network failures or 5xx. Retries use up to
three attempts (1 s, then 2 s) and never retry authorization denials. `downloadJob()` yields windows; the caller manages storage and total
size. Local abort does not cancel or delete a remote job.

### Negotiated OpenAI SSE

For POST JSON to `/chat/completions`, `/responses`, `/completions`, opt in
with `stream:true` and seq-0 `contentType` exactly
`application/json; mistl-stream=1`, only to a peer advertising the corresponding
service. The provider removes the marker before forwarding upstream. For
`text/event-stream`, every wire chunk is **independently** base64 encoded
(unlike buffered transfers). Chunk boundaries need not align with SSE events
or UTF-8 characters. Metadata rides on seq 0, contiguous bytes are emitted in
order and the sender ends with an empty `last:true` chunk. Limits: 9 KiB
raw/chunk, sequence ≤65536, 18 MiB cumulative, 30 s idle after first response,
120 s total. Non-SSE responses (e.g. JSON errors) fall back to normal buffered
encoding. `parseSse()` handles framing, not OpenAI JSON/sentinel semantics.

```json
{"v":1,"type":"oai_response","id":"s1","seq":0,"last":false,"data":"ZGF0YTog","status":200,"contentType":"text/event-stream"}
{"v":1,"type":"oai_response","id":"s1","seq":1,"last":false,"data":"W0RPTkVdCgo="}
{"v":1,"type":"oai_response","id":"s1","seq":2,"last":true,"data":""}
```

```ts
import { OaiTunnelClient } from '@tik-choco/mistai'

const tunnel = new OaiTunnelClient({ createNode, nodeIdStorageKey: 'my-app:node-id' })
const res = await tunnel.request(roomId, { path: '/chat/completions', body: JSON.stringify(payload) })
```

On the provider side, pass `resolveOaiUpstream` to `useNetworkProvider` rather than constructing
`OaiTunnelProvider` directly.

## DID peer authentication and capabilities

With `peerAuth` enabled, `Network` also processes a separate reliable UTF-8
JSON message family keyed by `t` (not AI `v`/`type`/`kind`). AI wire version
remains 1. An Ed25519 DID is a `did:key:z` base58btc encoding of the Ed25519
multicodec prefix and public key; node ID is the lowercase hex of the first
eight bytes of SHA-256 of the UTF-8 DID. Authentication must derive this ID
before initializing the node. `nodeIdForDid()` implements that derivation.

A peer may instead use mistlib's key-bound node ID: `k1` followed by the
lowercase hex of the first 16 bytes of SHA-256 over the UTF-8 string
`mistlib/node-id/v1`, one zero byte and the raw 32-byte Ed25519 public key.
Receivers pick the expected value from the shape of the sender's node ID: exactly
`k1` + 32 lowercase hex must equal the key-bound value and never falls back to
the 64-bit one; anything else must equal the 64-bit value. `nodeIdMatchesDid()`
implements this check. mistai still uses the 64-bit form for its own ID.

`mistl-did-hello-v1` contains `t`, `room`, `node`, `fromId`, `ts` (Unix ms),
`nonce`, optional boolean `re` (default false), optional string array `ses` (the
purposes for which the sender accepts peer sessions) and `signature` (unpadded
base64url Ed25519). Hello size is limited to 2048 bytes, timestamp skew to
120 s and nonce to 1–64 UTF-8 bytes. Verification binds the DID to the actual
transport sender and room, validates the signature and checks replay state.
Signed bytes are UTF-8 canonical JSON with only the top-level `signature`
removed, recursive object-key sorting by UTF-8 byte order, array order and
null retained. This is not the older identity delegation signing format.

On join/peer connection send a signed hello; a valid non-reply hello may
receive a direct reply (`re:true`), never reply to a reply. Fresh hellos are
broadcast every 30 s. Verified DID state expires after 120 s and is removed
on disconnect/room leave; reply spacing is at least 10 s per peer/room.
Registry limits are 1024 peers total, 256 per room, nonce cache 4096.

The transport states the sender of every message but does not prove it, and a
hello can be repeated by others. A verified hello therefore only helps to find
peers and to show them; it never decides access.

### Peer sessions

Messages that need a known sender travel in an encrypted session between two
peers. The handshake is `Noise_XX_25519_ChaChaPoly_SHA256`. Its prologue covers
the room, the purpose and both node IDs, and each side signs the handshake hash
with its DID key, so the DID belongs to that one channel. The wire format is
the peer session v1 format shared with mistl; mistai runs its test vectors
(`src/__tests__/vectors/auth-session-v1.json`).

- Frames are binary and start with the bytes `00 6d 73 01`, so they cannot be
  mistaken for JSON messages. Peers without sessions ignore them.
- mistai uses the purposes `ai` (all AI messages of this document) and
  `capability` (`mistl-cap-present-v1` and `mistl-cap-deliver-v1`).
- With `peerAuth`, mistai opens a session to every peer whose hello lists the
  purpose in `ses`. Until then, and for peers without sessions, AI messages use
  the plain transport and their sender counts as unauthenticated.
- Once a session with a node ID has been established, plain AI messages that
  state this node ID are dropped until the page is reloaded, also after the
  peer leaves the room. If no session can be made any more, sending fails; it
  does not fall back to plain messages.
- A session is renewed after 30 minutes and ends after 60. A peer that lost its
  state, for example by a reload, answers with a reset and a new session follows.
- One page has one node, so all mistai stacks on it share their sessions.

Access rules, capabilities and per-peer limits must use only the DID of the
session or a signature on the message itself. With an allowlist, a peer without
a session is refused. A provider open to everybody still answers anonymous peers.

### Capabilities

Signed grants use `mistl-cap-v1`. Required fields: `t`, `id` (32 lowercase
hex), issuer `fromId`, holder `aud`, `svc` (`ai` / `escrow`), actions `act`
(`infer` for AI, `read` / `write` for escrow), resource `res` (`*` for AI),
`nbf`, `exp` (Unix ms), and `signature`. Optional `to` lists up to eight
provider DIDs, `lim` carries period (`day`, `month`, `total`) and numeric
usage ceilings, and `prf` is a signed parent grant. The entire capability
is limited to 8 KiB, the chain to three links, each validity span to 366 days;
child issuer must equal parent holder and child permissions cannot widen.
Verification also depends on trusted roots, holder/recipient, current time,
revocation and requested action/resource. JS numeric fields must be safe integers.

| Message | Purpose |
|---|---|
| `mistl-cap-present-v1` (`cap`) | Holder presents grant to a recipient; only in a `capability` session |
| `mistl-cap-deliver-v1` (`cap`) | Issuer delivers grant to holder; only in a `capability` session |
| `mistl-cap-revoke-v1` (`fromId`, `ids`, `ts`, `signature`) | Signed revocation; also accepted on the plain transport because the signature proves the issuer |

Present/deliver wrappers are unsigned, so they count only for the DID of the
session they arrive in; the contained grant is signed. Held
grants are re-presented every 60 s, spaced about 1.1 s apart; issued revokes
are resent every 5 min. There is no registration ACK. After authorization,
discovery may need a fresh `consumer_hello`; retry discovery, not inference.
Held limit 256 (16/issuer); presented limit 1024 (8/peer); issued limit 1024.
Anonymous peers remain compatible where allowed by host policy. The host is
responsible for enforcement (deny, allow, capability, open mode) and metering;
peer authentication alone does not automatically deny AI messages or debit quotas.

## Service API v1 (HTTP, not P2P)

The mistl dashboard exposes `/service/v1` with scoped bearer tokens. It is
separate from the AI tunnel and DID handshake. `usage` scope reads info,
usage and usage events; `manage` includes those and grants, infer-token
management and capabilities. Infer-only tokens cannot call management endpoints.
Write bodies are JSON objects (64 KiB max, Content-Type and Content-Length
required); success uses 200/201, errors use `{ "error": { "code", "message" } }`.
See the [Service API client and endpoints](api.md#mistl-service-api-v1).

## Transport injection

The library never imports mistlib. `Network` / `ConsumerClient` / `useNetworkProvider` accept
`createNode: (nodeId) => MistNodeLike`, and anything satisfying `MistNodeLike` (`init` / `onEvent`
/ `joinRoom` / `leaveRoom` / `sendMessage`) works. The event/delivery constants (`EVENT_RAW=0`,
`EVENT_PEER_CONNECTED=2`, `EVENT_PEER_DISCONNECTED=3`, `DELIVERY_RELIABLE=0`) are re-declared and
exported by the library.

At a lower level, `ConsumerService` / `ProviderService` / `VoiceConsumerService` /
`VoiceProviderService` take only a `SendFn = (toId, msg) => void`, so they can be wired straight
into a transport that doesn't involve a mesh node at all.

## One node per page

The mistlib web wrapper allows one active node per page. That node can be in many rooms at once.
Several network stacks on one page (a consumer, a provider, a tunnel client) must therefore share
it. Let exactly one owner create the real node:

| | mistai `createSharedNodeScope` | mistseed `createSharedMistaiNode` (optional package) |
| --- | --- | --- |
| Unit | One real node per scope. A process can hold several scopes, e.g. for tests or headless peers with separate identities | One real node per page, shared with mistseed's other features |
| Who creates the node | The factory you pass in | mistseed, after `configureNode()` |
| Node id | The first handle's id. A `peerAuth` join fails if it is not the DID-derived id | `currentNodeId()`, one per tab. The requested id is ignored |
| Leaving a room | When the last handle in the scope leaves | When the last lease on the page is released, if mistseed joined the room |
| Ending the node | mistai never ends it; the app owns it | `setNetworkEnabled(false)` leaves every room |

- Without mistseed, create one scope per page and pass it to every stack.
- If the page already uses `@tik-choco/mistseed/node`, pass `createSharedMistaiNode` from
  `@tik-choco/mistseed/mistai` as `createNode`. Wrapping it in a scope,
  `createSharedNodeScope(id => createSharedMistaiNode(id))`, also works. Do not also create a
  `MistNode`.
- To use `peerAuth` over mistseed's node, save the id from `nodeIdForDid(did)` in `sessionStorage`
  under `<app>:node-id` (or your `nodeIdKey`) before mistseed first reads the node id. Otherwise the
  join fails, because the page id does not match the DID. This needs a mistseed whose handles
  implement `requireNodeId`. The npm release 0.3.1 does not: there the join succeeds but peers
  cannot verify you, so use a mistai scope that creates the `MistNode`.
- A custom shared node should also implement `requireNodeId` and throw on a mismatch. Scopes
  forward the check to it.

mistai does not import or depend on mistseed.

A shared scope hands out lightweight handles: events fan out to every handle (filtered by the
rooms *that handle* joined), and room departure is reference-counted so one stack disconnecting
doesn't evict a room-mate. The one real consequence: every handle sharing a scope is one peer on
the wire, so a page's own provider can't be discovered by that same page's consumer if they share
a scope (broadcasts are not looped back to the sender) — a degenerate case with no practical loss.

```ts
import { createSharedNodeScope } from '@tik-choco/mistai'
import { MistNode } from '../vendor/mistlib/wrappers/web/index.js'

// Once per page, reused as `createNode` by every stack that should share an identity:
export const createSharedMistNode = createSharedNodeScope((nodeId) => new MistNode(nodeId))
```

Apps with only one network stack alive at a time don't need this — pass the raw
`(id) => new MistNode(id)` factory directly.
