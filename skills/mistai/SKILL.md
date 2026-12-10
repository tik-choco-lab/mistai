---
name: mistai
description: Use the @tik-choco/mistai TypeScript library to call OpenAI-compatible models, share a model connection with peers in a MistLib room (chat, TTS, STT, OpenAI tunnel), or add the TikChoco shared model settings UI. Use when asked to integrate mistai, choose between its entry points, connect a consumer to a room provider, or verify a mistai integration without a browser UI.
---

# mistai

mistai is a library, not an app. It speaks mistllm-wire v1 over a transport you inject
(`MistNodeLike`, usually a pinned MistLib `MistNode`). Read [llms.txt](../../llms.txt) first
for the product map.

## 1. Pick the path

| Goal | Use | Network needed |
| --- | --- | --- |
| Stream a chat reply from an OpenAI-compatible URL (OpenAI, Ollama, `mistl ai serve`) | `streamChatCompletion` from `@tik-choco/mistai` | HTTP only |
| Use models shared by peers in a room | `createSharedNodeScope` + `createRoomConsumers` + `requestRoomChat` / `requestRoomTts` / `requestRoomStt` / `requestRoomOpenAi` | MistLib node |
| Share your model with a room | `RoomProviderService` (config driven) or `Network` + `ProviderService` (custom callback) | MistLib node |
| Settings screen for connections, tasks and sharing | `LlmSettings` from `/preact`, or `mountLlmSettings` from `/dom` without Preact | — |
| No code, from a terminal | The [mistl](https://github.com/tik-choco/mistl) CLI: `mistl ai serve start` exposes a local OpenAI-compatible API you can then call with `streamChatCompletion` | mistl |

Exact signatures: [docs/api.md](../../docs/api.md). Full export list:
[docs/exports.md](../../docs/exports.md). Do not import from `dist/` paths or `src/`;
only the entry points in `package.json` `exports` are public.

## 2. Install a pinned version

1. Run `npm view @tik-choco/mistai dist-tags`. Use `latest` unless the user asked for the beta (`next`).
2. `npm install --save-exact @tik-choco/mistai@<version>`. Install `preact` only for `/preact`.
3. For rooms, also pin MistLib. Every peer in a room must run the same MistLib version; follow
   the MistLib README and its `mistlib-getting-started` skill to choose it.

## 3. Implement

- Copy [examples/headless-room-chat.mjs](../../examples/headless-room-chat.mjs) for a provider
  and a consumer in one script. Replace its in-memory bus with your `MistNode` factory and its
  stub `callLlm` with `streamChatCompletion`.
- For an app, follow the README sections "Shared connections and references" and
  "One node, multiple rooms". Call `createRoomConsumers` once at startup.
- Outside a browser, the default config store and node-id storage need `localStorage`. Pass
  `nodeId` explicitly and use `createMemoryLlmConfigStore` (or your own store) instead.
- Never send the API key to peers or put it in code you hand over. The provider keeps it; the
  consumer only names a model.
- Handle `MistaiError`: `code` tells why a request failed (no provider, model not shared,
  tools unsupported, upstream HTTP error). See "Errors and compatibility" in docs/api.md.

## 4. Verify

Done means a request produced a reply, not that the code compiled.

1. Library and wiring, no UI: `npm run build && node examples/headless-room-chat.mjs` in a
   clone of mistai prints `OK headless room chat`. Run your adapted copy the same way.
2. HTTP path: call `streamChatCompletion` against the user's endpoint (or `mistl ai serve`)
   and check that `onDelta` fired and the final text is non-empty.
3. Room path: run a provider and a consumer as two processes or two browser tabs on the same
   room and MistLib version, then send one `requestRoomChat`.

## 5. Report honestly

State which of these you ran and say "not run" for the rest: in-memory example, HTTP endpoint
(which one), two real peers (same machine or two devices), the mistai and MistLib versions
used. Unit tests and the in-memory example do not prove real-network connectivity.
