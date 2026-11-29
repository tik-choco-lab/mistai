import { afterEach, describe, expect, it, vi } from "vitest";
import { OaiTunnelClient, OaiTunnelProvider, type OaiUpstreamResolver, type OaiTunnelProviderOptions } from "../tunnel.js";
import { EVENT_RAW } from "../node.js";
import { decode, encode, type ProtocolMessage, type OaiRequestMsg } from "../protocol.js";
import { createOaiRequestChunks, createOaiResponseChunks, OaiChunkAssembler, MAX_OAI_BYTES } from "../oai-chunks.js";
import { buildMultipart, parseMultipart } from "../oai-multipart.js";
import { OAI_STREAM_CONTENT_TYPE } from "../oai-stream.js";
import { MistaiError } from "../errors.js";
import { FakeMistNode, SlowInitFakeMistNode, flushMicrotasks } from "./fake-node.js";

const enc = new TextEncoder(), dec = new TextDecoder();
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const parse = (reply: { body: Uint8Array }) => JSON.parse(dec.decode(reply.body));
const upstream = { baseUrl: "https://api.example.test/v1", apiKey: "host-key", model: "internal-model" };

interface Peer {
  id: string;
  models?: string[];
  services: string[];
  resolve?: OaiUpstreamResolver;
  fetch?: typeof fetch;
  options?: OaiTunnelProviderOptions;
}

/** All network and HTTP activity is an in-memory fixture. Announcements
 * arrive in one discovery batch; responses traverse the real wire codec. */
function harness(specs: Peer[]) {
  const node = new FakeMistNode("consumer");
  const peers = new Map<string, OaiTunnelProvider>();
  const replies: { peer: string; msg: ProtocolMessage }[] = [];
  for (const spec of specs) if (spec.resolve || spec.fetch) {
    peers.set(spec.id, new OaiTunnelProvider((to, msg) => {
      replies.push({ peer: spec.id, msg });
      if (to === node.nodeId) node.emit(EVENT_RAW, spec.id, encode(msg));
    }, spec.resolve ?? (() => upstream), { ...spec.options, fetch: spec.fetch }));
  }
  const send = node.sendMessage.bind(node);
  node.sendMessage = (to, payload, delivery, room) => {
    send(to, payload, delivery, room);
    const msg = decode(payload);
    if (msg?.type === "consumer_hello") {
      for (const spec of specs) if (to == null || spec.id === to)
        node.emit(EVENT_RAW, spec.id, encode({ v: 1, type: "provider_hello", models: spec.models, services: spec.services }));
    } else if (msg && to) peers.get(to)?.handleMessage(node.nodeId, msg);
  };
  const client = new OaiTunnelClient({ createNode: () => node, nodeId: node.nodeId, nodeIdStorageKey: "test" });
  cleanups.push(() => { client.disconnect(); for (const peer of peers.values()) peer.destroy(); });
  const requests = () => node.sentMessages().filter(
    (s): s is { toId: string; msg: OaiRequestMsg } => s.msg?.type === "oai_request" && typeof s.toId === "string");
  return { node, client, peers, requests, replies };
}
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function lastResponse(replies: readonly { peer: string; msg: ProtocolMessage }[], id: string) {
  const assembler = new OaiChunkAssembler();
  let result;
  for (const { peer, msg } of replies) if (msg.type === "oai_response" && msg.id === id)
    result = assembler.push(peer, msg) ?? result;
  if (result?.type !== "oai_response") throw new Error("No complete response for " + id);
  return result;
}

describe("develop OAI tunnel integration", () => {
  it("routes an explicit model and retains binary content, status and untouched JSON values", async () => {
    const otherFetch = vi.fn(async () => json({}));
    const bytes = Uint8Array.from([0, 1, 2, 255, 128]);
    const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(bytes, { status: 201, headers: { "content-type": "image/png" } }));
    const { client, requests } = harness([
      { id: "other", models: ["other"], services: ["oai"], fetch: otherFetch },
      { id: "chosen", models: ["image-model"], services: ["oai"], fetch },
    ]);
    const body = '{"model":"image-model","seed":9007199254740993,"choice":{"2":"second","1":"first"},"prompt":"a cat"}';
    const result = await client.requestBytes("room", { path: "/images/generations", body });
    expect(result).toEqual({ status: 201, contentType: "image/png", body: bytes, providerId: "chosen" });
    expect(otherFetch).not.toHaveBeenCalled();
    expect(requests().map(x => x.toId)).toEqual(["chosen"]);
    expect(fetch.mock.calls[0][0]).toBe(upstream.baseUrl + "/images/generations");
    expect(fetch.mock.calls[0][1]?.body).toBe(body.replace("image-model", upstream.model));
  });

  it("reports known-model absence without falling back to a peer with an unknown model list", async () => {
    vi.useFakeTimers();
    const { client, requests } = harness([
      { id: "known", models: ["other"], services: ["oai"] },
      { id: "unknown", services: ["oai"] },
    ]);
    const pending = client.requestBytes("room", { path: "/videos", body: '{"model":"video-model"}' });
    const assertion = expect(pending).rejects.toMatchObject({ code: "MODEL_NOT_FOUND" });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(requests()).toHaveLength(0);
  });

  it("requires the dedicated capability for responses and preserves upstream HTTP errors", async () => {
    const old = vi.fn(async () => json({}));
    const modern = vi.fn(async () => json({ error: { message: "rate limited" } }, 429));
    const { client, requests } = harness([
      { id: "old", models: ["m"], services: ["oai"], fetch: old },
      { id: "modern", models: ["m"], services: ["oai_responses"], fetch: modern },
    ]);
    const reply = await client.request("room", { path: "/responses", body: '{"model":"m","input":"hello"}' });
    expect(reply).toMatchObject({ status: 429, body: '{"error":{"message":"rate limited"}}', providerId: "modern" });
    expect(requests().map(x => x.toId)).toEqual(["modern"]);
    expect(old).not.toHaveBeenCalled();
  });

  it("applies endpoint policy on both sides; missing model is an HTTP error", async () => {
    const fetch = vi.fn(async () => json({}));
    const resolve = vi.fn(() => upstream);
    const { client, peers, replies, requests } = harness([{ id: "provider", services: ["oai"], fetch, resolve }]);
    await expect(client.requestBytes("room", { method: "GET", path: "/health" })).rejects.toMatchObject({ code: "UNSUPPORTED_PATH" });
    expect(await client.requestBytes("room", { path: "/images/generations", body: "{}" })).toMatchObject({ status: 400 });
    expect(requests()).toHaveLength(0);
    const provider = peers.get("provider")!;
    for (const part of createOaiRequestChunks("local-only", new Uint8Array(), { method: "GET", path: "/health" }))
      provider.handleMessage("consumer", part);
    for (const part of createOaiRequestChunks("no-model", enc.encode("{}"), { path: "/images/generations" }))
      provider.handleMessage("consumer", part);
    await flushMicrotasks();
    expect(replies.find(x => x.msg.type === "oai_error" && x.msg.id === "local-only")?.msg).toMatchObject({ code: "unsupported_path" });
    expect(lastResponse(replies, "no-model").metadata.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("correlates response chunks and errors to the selected provider", async () => {
    const { client, node, requests } = harness([
      { id: "selected", models: ["m"], services: ["oai"] },
      { id: "another", models: ["m"], services: ["oai"] },
    ]);
    const pending = client.requestBytes("room", { method: "GET", path: "/models", providerId: "selected" });
    void pending.catch(() => {});
    await vi.waitFor(() => expect(requests()).toHaveLength(1));
    const id = requests()[0].msg.id;
    node.emit(EVENT_RAW, "another", encode({ v: 1, type: "oai_error", id, message: "not this request's provider", code: "forbidden" }));
    for (const part of createOaiResponseChunks(id, enc.encode("other")))
      node.emit(EVENT_RAW, "another", encode(part));
    // Ordinary response from the actual selected provider.
    const bytes = enc.encode("x".repeat(10_000) + "日本語");
    const parts = createOaiResponseChunks(id, bytes, { status: 200, contentType: "text/plain" });
    for (const part of [...parts].reverse()) node.emit(EVENT_RAW, "selected", encode(part));
    expect(await pending).toEqual({ status: 200, contentType: "text/plain", body: bytes, providerId: "selected" });
  });

  it("prefers modern multipart and forwards the model replacement without changing other parts", async () => {
    const legacy = vi.fn(async () => json({}));
    const modern = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => json({ data: [] }));
    const { client, requests } = harness([
      { id: "legacy", models: ["m"], services: ["oai"], fetch: legacy },
      { id: "modern", models: ["m"], services: ["oai", "oai_multipart"], fetch: modern },
    ]);
    const parts = [
      { name: "model", bytes: enc.encode("m") },
      { name: "image", fileName: "a.png", contentType: "image/png", bytes: Uint8Array.of(0, 255, 1) },
      { name: "image", fileName: "b.png", contentType: "image/png", bytes: Uint8Array.of(2, 128, 3) },
      { name: "prompt", bytes: enc.encode("edit") },
    ];
    const form = buildMultipart(parts, "test-boundary");
    await client.requestBytes("room", { path: "/images/edits", ...form });
    expect(legacy).not.toHaveBeenCalled();
    expect(requests().map(x => x.toId)).toEqual(["modern"]);
    const init = modern.mock.calls[0][1]!;
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe(form.contentType);
    const forwarded = parseMultipart(init.body as Uint8Array, form.contentType);
    expect(forwarded.parts.map(p => ({ name: p.name, fileName: p.fileName, bytes: p.bytes })))
      .toEqual(parts.map(p => ({ name: p.name, fileName: p.fileName, bytes: p.name === "model" ? enc.encode(upstream.model) : p.bytes })));
  });

  it("uses JSON fallback only on a compatible legacy multipart endpoint", async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => json({ data: [] }));
    const { client, requests } = harness([{ id: "legacy", models: ["m"], services: ["oai"], fetch }]);
    const form = buildMultipart([
      { name: "model", bytes: enc.encode("m") }, { name: "image", fileName: "a.png", contentType: "image/png", bytes: Uint8Array.of(0, 255) },
    ], "test-boundary");
    expect((await client.requestBytes("room", { path: "/images/edits", ...form })).status).toBe(200);
    expect(requests()[0].msg.contentType).toBe("application/json");
    expect(JSON.parse(fetch.mock.calls[0][1]!.body as string)).toMatchObject({ model: upstream.model, image: "data:image/png;base64,AP8=" });
  });

  it("does not send multipart-only requests to legacy peers", async () => {
    vi.useFakeTimers();
    const { client, requests } = harness([{ id: "legacy", models: ["m"], services: ["oai"] }]);
    const form = buildMultipart([{ name: "model", bytes: enc.encode("m") },
      { name: "file", fileName: "voice.wav", contentType: "audio/wav", bytes: Uint8Array.of(1, 2, 3) }], "test-boundary");
    const pending = client.requestBytes("room", { path: "/audio/translations", ...form });
    const assertion = expect(pending).rejects.toMatchObject({ code: "UNSUPPORTED_SERVICE" });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(requests()).toHaveLength(0);
  });

  it("pins job creation, lists only bound providers, preserves ownership and handles DELETE", async () => {
    const fetchA = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return json({ id: "video_a", status: "queued", created_at: 1 }, 202);
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      if (String(url).endsWith("/videos")) return json({ object: "list", data: [
        { id: "video_a", created_at: 1 }, { id: "unbound", created_at: 9 },
      ] });
      return json({ id: "video_a", status: "completed" });
    });
    const fetchB = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST" ? json({ id: "video_b", status: "queued", created_at: 2 }, 201)
        : json({ object: "list", data: [{ id: "video_b", created_at: 2 }] }));
    const otherFetch = vi.fn(async () => json({}));
    const resolveA = vi.fn(() => upstream);
    const { client, peers, replies, requests } = harness([
      { id: "other", models: ["other"], services: ["oai"], fetch: otherFetch },
      { id: "a", models: ["video-a"], services: ["oai"], fetch: fetchA, resolve: resolveA },
      { id: "b", models: ["video-b"], services: ["oai"], fetch: fetchB },
    ]);
    const a = await client.createMediaJob("room", "videos", { body: '{"model":"video-a","prompt":"waves"}' });
    const b = await client.createMediaJob("room", "videos", { body: '{"model":"video-b"}' });
    expect(a.job).toEqual({ roomId: "room", family: "videos", id: "video_a", providerId: "a" });
    expect(b.job?.providerId).toBe("b");
    expect(parse(await client.getJob(a.job!))).toEqual({ id: "video_a", status: "completed" });
    expect(requests().at(-1)?.toId).toBe("a");
    const list = parse(await client.listJobs("room", "videos"));
    expect(list.data.map((job: { id: string }) => job.id)).toEqual(["video_b", "video_a"]);
    expect(otherFetch).not.toHaveBeenCalled();
    expect(resolveA).toHaveBeenCalledTimes(1); // pinned operations use the stored upstream
    // An independent peer has no binding for this job.
    for (const part of createOaiRequestChunks("other-peer-job", new Uint8Array(), { method: "GET", path: "/videos/video_a" }))
      peers.get("a")!.handleMessage("other-consumer", part);
    await flushMicrotasks();
    expect(lastResponse(replies, "other-peer-job").metadata.status).toBe(404);
    const count = requests().length;
    expect((await client.requestBytes("room", { path: "/videos/unknown", method: "GET" })).status).toBe(404);
    expect((await client.getJob({ ...a.job!, roomId: "another-room" })).status).toBe(404);
    expect(requests()).toHaveLength(count);
    expect((await client.deleteJob(a.job!)).status).toBe(204);
    expect(requests().at(-1)?.msg).toMatchObject({ path: "/videos/video_a", method: "DELETE", data: "" });
    expect(fetchA.mock.calls.at(-1)?.[1]).toMatchObject({ method: "DELETE", body: undefined });
    expect((await client.getJob(a.job!)).status).toBe(404);
    expect(parse(await client.listJobs("room", "videos")).data).toEqual([{ id: "video_b", created_at: 2 }]);
  });

  // mistl develop src/ai/api_server.rs:185-214: the first window is fetched once.
  it("downloads a pinned content window with Range and variant; the first window is not retried", async () => {
    const bytes = Uint8Array.of(0, 255, 3, 9);
    let fail = true;
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return json({ id: "video_1", status: "queued" }, 202);
      if (fail) throw new Error("temporary transport error");
      return new Response(bytes, { status: 206, headers: { "content-type": "video/mp4" } });
    });
    const { client, requests } = harness([{ id: "video", models: ["m"], services: ["oai"], fetch }]);
    const { job } = await client.createMediaJob("room", "videos", { body: '{"model":"m"}' });
    const sleep = vi.fn(async (_ms: number) => {});
    const collect = async () => { const out: Uint8Array[] = []; for await (const c of client.downloadJob(job!, { variant: "video", sleep })) out.push(c); return out; };
    await expect(collect()).rejects.toThrow();
    expect(sleep).not.toHaveBeenCalled();
    fail = false;
    expect(await collect()).toEqual([bytes]);
    expect(fetch.mock.calls[2][0]).toBe(upstream.baseUrl + "/videos/video_1/content?variant=video");
    expect(fetch.mock.calls[2][1]?.headers).toMatchObject({ Range: "bytes=0-8388607" });
    expect(requests().slice(1).map(r => [r.toId, r.msg.path])).toEqual([
      ["video", "/videos/video_1/content?variant=video&range=0-8388607"],
      ["video", "/videos/video_1/content?variant=video&range=0-8388607"],
    ]);
  });

  it("relativizes 3D artifact URLs and uses the known status byte count", async () => {
    const id = "gen3d_" + "a".repeat(32);
    const job = { id, data: [{ url: "https://api.example.test/object.glb", bytes: 3 }] };
    const fetch = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) =>
      String(url).endsWith("/content") ? new Response(Uint8Array.of(1, 2, 3), { status: 206 }) : json(job));
    const { client } = harness([{ id: "3d", models: ["m"], services: ["oai"], fetch }]);
    const result = await client.createMediaJob("room", "3d", { body: '{"model":"m","background":true}' });
    expect(parse(result.response).data[0].url).toBe("/3d/generations/" + id + "/content");
    const chunks: Uint8Array[] = [];
    for await (const chunk of client.downloadJob(result.job!)) chunks.push(chunk);
    expect(chunks).toEqual([Uint8Array.of(1, 2, 3)]);
    expect(fetch.mock.calls.at(-1)?.[1]?.headers).toMatchObject({ Range: "bytes=0-2" });
    expect(fetch.mock.calls.at(-1)?.[0]).toBe(upstream.baseUrl + "/3d/generations/" + id + "/content");
  });

  it("negotiates SSE by endpoint and relays independently encoded bytes incrementally", async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    const fetch = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(stream, { headers: { "content-type": "text/event-stream" } }));
    const { client, requests, replies } = harness([
      { id: "legacy", models: ["m"], services: ["oai"] },
      { id: "modern", models: ["m"], services: ["oai_chat"], fetch },
    ]);
    const promise = client.requestStream("room", { path: "/chat/completions", body: '{"model":"m","messages":[],"stream":true}' });
    controller.enqueue(enc.encode("data: "));
    const response = await promise;
    expect(response).toMatchObject({ status: 200, contentType: "text/event-stream", providerId: "modern" });
    expect(requests()[0]).toMatchObject({ toId: "modern", msg: { contentType: OAI_STREAM_CONTENT_TYPE } });
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({ "Content-Type": "application/json" });
    const reader = response.body.getReader();
    expect(dec.decode((await reader.read()).value)).toBe("data: ");
    expect(replies.some(x => x.msg.type === "oai_response" && x.msg.last)).toBe(false);
    controller.enqueue(enc.encode("[DONE]\n\n"));
    controller.close();
    expect(dec.decode((await reader.read()).value)).toBe("[DONE]\n\n");
    expect((await reader.read()).done).toBe(true);
    expect(replies.at(-1)?.msg).toMatchObject({ type: "oai_response", last: true, data: "" });
  });

  it("accepts a normal JSON error on a negotiated streaming request", async () => {
    const fetch = vi.fn(async () => json({ error: "not available" }, 429));
    const { client } = harness([{ id: "modern", models: ["m"], services: ["oai_responses"], fetch }]);
    const response = await client.requestStream("room", { path: "/responses", body: '{"model":"m","stream":true}' });
    expect(response.status).toBe(429);
    expect(response.contentType).toBe("application/json");
    expect(await new Response(response.body).json()).toEqual({ error: "not available" });
  });

  it("never negotiates incremental streaming to an oai-only peer", async () => {
    vi.useFakeTimers();
    const { client, requests } = harness([{ id: "legacy", models: ["m"], services: ["oai"] }]);
    const promise = client.requestStream("room", { path: "/chat/completions", body: '{"model":"m","stream":true}' });
    const assertion = expect(promise).rejects.toMatchObject({ code: "UNSUPPORTED_SERVICE" });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(requests()).toHaveLength(0);
  });

  it("preserves remote authorization codes and never retries the request", async () => {
    const fetch = vi.fn(async () => json({}));
    const authorize = vi.fn(() => { throw new MistaiError("FORBIDDEN", "Access denied"); });
    const { client, requests } = harness([{ id: "p", models: ["m"], services: ["oai"], fetch, options: { authorize } }]);
    await expect(client.requestBytes("room", { path: "/videos", body: '{"model":"m"}' }))
      .rejects.toMatchObject({ code: "FORBIDDEN", remoteCode: "forbidden", details: { code: "forbidden" } });
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ fromId: "consumer", model: "m", policy: expect.objectContaining({ createsJob: true }) }));
    expect(requests()).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("distinguishes model_not_shared from request_rejected and retains an unknown remote code", async () => {
    const fetch = vi.fn(async () => json({}));
    const resolve = vi.fn<OaiUpstreamResolver>(() => { throw new Error("model_not_shared"); });
    const { client, requests } = harness([{ id: "p", models: ["m"], services: ["oai"], fetch, resolve }]);
    await expect(client.requestBytes("room", { path: "/videos", body: '{"model":"m"}' }))
      .rejects.toMatchObject({ code: "MODEL_NOT_SHARED", remoteCode: "model_not_shared" });
    resolve.mockImplementation(() => { throw MistaiError.fromRemote("Future error", "future_code"); });
    await expect(client.requestBytes("room", { path: "/videos", body: '{"model":"m"}' }))
      .rejects.toMatchObject({ code: "REMOTE_ERROR", remoteCode: "future_code", details: { code: "future_code" } });
    expect(requests()).toHaveLength(2);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not retry a content window denied by the bound provider", async () => {
    const fetch = vi.fn(async () => json({ id: "video_1" }, 202));
    const { client, requests } = harness([{ id: "p", models: ["m"], services: ["oai"], fetch,
      options: { authorize: context => {
        if (context.policy.jobOperation === "content") throw new MistaiError("USAGE_LIMIT_EXCEEDED", "Limit reached");
      } } }]);
    const { job } = await client.createMediaJob("room", "videos", { body: '{"model":"m"}' });
    const sleep = vi.fn(async (_ms: number) => {});
    await expect(client.downloadJob(job!, { sleep }).next()).rejects.toMatchObject({ code: "USAGE_LIMIT_EXCEEDED" });
    expect(sleep).not.toHaveBeenCalled();
    expect(requests()).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("uses the image-specific timeout instead of the standard 120 seconds", async () => {
    vi.useFakeTimers();
    const { client, requests } = harness([{ id: "p", models: ["m"], services: ["oai"] }]);
    const pending = client.requestBytes("room", { path: "/images/generations", body: '{"model":"m"}' });
    const failed = vi.fn();
    void pending.catch(failed);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(requests()).toHaveLength(1);
    expect(failed).not.toHaveBeenCalled();
    const assertion = expect(pending).rejects.toMatchObject({ code: "REQUEST_TIMEOUT" });
    await vi.advanceTimersByTimeAsync(480_000);
    await assertion;
  });

  it("cancels a request still waiting for the session join", async () => {
    const node = new SlowInitFakeMistNode("consumer");
    const client = new OaiTunnelClient({ createNode: () => node, nodeIdStorageKey: "test" });
    const pending = client.requestBytes("room", { method: "GET", path: "/models" });
    const assertion = expect(pending).rejects.toMatchObject({ code: "PROVIDER_DISCONNECTED" });
    client.disconnect();
    await assertion;
    node.releaseInit();
    await flushMicrotasks();
    expect(node.joinedRooms).toHaveLength(0);
  });

  it("aborts only the calling join waiter and never sends a pre-aborted request", async () => {
    const node = new SlowInitFakeMistNode("consumer");
    const client = new OaiTunnelClient({ createNode: () => node, nodeIdStorageKey: "test" });
    cleanups.push(() => client.disconnect());
    const ctrl = new AbortController();
    const reason = new Error("stop");
    const pending = client.request("room", { method: "GET", path: "/models", signal: ctrl.signal });
    const assertion = expect(pending).rejects.toBe(reason);
    ctrl.abort(reason);
    await assertion;
    await expect(client.requestBytes("room", { method: "GET", path: "/models", signal: ctrl.signal })).rejects.toBe(reason);
    const other = client.request("room", { method: "GET", path: "/models" });
    node.releaseInit();
    await vi.waitFor(() => expect(node.joinedRooms).toEqual(["room"]));
    node.emit(EVENT_RAW, "p", encode({ v: 1, type: "provider_hello", models: ["m"], services: ["oai"] }));
    await vi.waitFor(() => expect(node.sentMessages().filter(s => s.msg?.type === "oai_request")).toHaveLength(1));
    const msg = node.sentMessages().find(s => s.msg?.type === "oai_request")!.msg as OaiRequestMsg;
    for (const part of createOaiResponseChunks(msg.id, enc.encode("ok"))) node.emit(EVENT_RAW, "p", encode(part));
    expect(await other).toMatchObject({ body: "ok", providerId: "p" });
  });

  it("cleans up an aborted discovery waiter and does not dispatch it on a later hello", async () => {
    const { client, node, requests } = harness([]);
    const ctrl = new AbortController();
    const add = vi.spyOn(ctrl.signal, "addEventListener");
    const remove = vi.spyOn(ctrl.signal, "removeEventListener");
    const pending = client.requestBytes("room", { path: "/music", body: '{"model":"m"}', strictModel: true, signal: ctrl.signal });
    const assertion = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(add.mock.calls.length).toBeGreaterThanOrEqual(2));
    ctrl.abort();
    await assertion;
    node.emit(EVENT_RAW, "p", encode({ v: 1, type: "provider_hello", models: ["m"], services: ["oai"] }));
    await flushMicrotasks();
    expect(requests()).toHaveLength(0);
    expect(remove.mock.calls.length).toBe(add.mock.calls.length);
  });

  it("discards an aborted buffered reply and leaves a concurrent request untouched", async () => {
    const { client, node, requests } = harness([{ id: "p", models: ["m"], services: ["oai"] }]);
    const ctrl = new AbortController();
    const remove = vi.spyOn(ctrl.signal, "removeEventListener");
    const first = client.requestBytes("room", { method: "GET", path: "/models", signal: ctrl.signal });
    const assertion = expect(first).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(requests()).toHaveLength(1));
    const chunks = createOaiResponseChunks(requests()[0].msg.id, new Uint8Array(20_000));
    node.emit(EVENT_RAW, "p", encode(chunks[0]));
    ctrl.abort();
    await assertion;
    expect(remove).toHaveBeenCalledTimes(2); // join + buffered request
    const other = client.requestBytes("room", { method: "GET", path: "/models" });
    await vi.waitFor(() => expect(requests()).toHaveLength(2));
    for (const part of chunks.slice(1)) node.emit(EVENT_RAW, "p", encode(part));
    for (const part of createOaiResponseChunks(requests()[1].msg.id, Uint8Array.of(7))) node.emit(EVENT_RAW, "p", encode(part));
    expect(await other).toMatchObject({ providerId: "p", body: Uint8Array.of(7) });
  });

  it("aborts a stream after metadata, drops queued bytes and removes the listener", async () => {
    const { client, node, requests } = harness([{ id: "p", models: ["m"], services: ["oai_chat"] }]);
    const ctrl = new AbortController();
    const remove = vi.spyOn(ctrl.signal, "removeEventListener");
    const pending = client.requestStream("room", { path: "/chat/completions", body: '{"model":"m","stream":true}', signal: ctrl.signal });
    await vi.waitFor(() => expect(requests()).toHaveLength(1));
    const id = requests()[0].msg.id;
    node.emit(EVENT_RAW, "p", encode({ v: 1, type: "oai_response", id, seq: 0, last: false, status: 200, contentType: "text/event-stream", data: "YWJj" }));
    const response = await pending;
    expect(response.providerId).toBe("p");
    ctrl.abort();
    await expect(response.body.getReader().read()).rejects.toMatchObject({ name: "AbortError" });
    expect(remove).toHaveBeenCalled();
  });

  it("aborts a stream before metadata and ignores later wire replies", async () => {
    const { client, node, requests } = harness([{ id: "p", models: ["m"], services: ["oai_chat"] }]);
    const ctrl = new AbortController();
    const pending = client.requestStream("room", { path: "/chat/completions", body: '{"model":"m","stream":true}', signal: ctrl.signal });
    const assertion = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(requests()).toHaveLength(1));
    ctrl.abort();
    await assertion;
    for (const part of createOaiResponseChunks(requests()[0].msg.id, enc.encode("late"))) node.emit(EVENT_RAW, "p", encode(part));
  });

  it("strictModel refuses an unknown catalog for streaming", async () => {
    vi.useFakeTimers();
    const { client, requests } = harness([{ id: "unknown", services: ["oai_chat"] }]);
    const pending = client.requestStream("room", { path: "/chat/completions", body: '{"model":"m","stream":true}', strictModel: true });
    const assertion = expect(pending).rejects.toMatchObject({ code: "MODEL_NOT_FOUND" });
    await vi.advanceTimersByTimeAsync(10_000);
    await assertion;
    expect(requests()).toHaveLength(0);
  });

  it("polls and downloads music on the original provider, reports progress, and supports explicit deletion", async () => {
    const bytes = Uint8Array.of(0, 255, 3);
    const fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return json({ id: "music_1", status: "queued", progress: 0 }, 202);
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      if (String(url).endsWith("/content")) return new Response(bytes, { status: 206, headers: { "content-type": "audio/mpeg" } });
      return json({ id: "music_1", status: "completed", progress: 100 });
    });
    const { client, requests } = harness([{ id: "music", models: ["m"], services: ["oai"], fetch }, { id: "other", services: ["oai"] }]);
    const onProgress = vi.fn();
    const sleep = vi.fn(async () => {});
    const result = await client.requestMusic("room", { model: "m", prompt: "song" }, { sleep, onProgress });
    expect(result).toMatchObject({ providerId: "music", contentType: "audio/mpeg", body: bytes, job: { id: "music_1" } });
    expect(sleep).toHaveBeenCalledWith(5000);
    expect(onProgress.mock.calls.map(([p]) => [p.stage, p.progress, p.bytesReceived])).toEqual([
      ["polling", 0, 0], ["polling", 100, 0], ["downloading", 100, 0], ["downloading", 100, 3], ["completed", 100, 3],
    ]);
    expect(requests().map(x => [x.toId, x.msg.method])).toEqual([["music", "POST"], ["music", "GET"], ["music", "GET"]]);
    expect(await client.deleteJob(result.job)).toMatchObject({ status: 204, providerId: "music" });
  });

  it("aborts music polling without implicit DELETE, and allows explicit cancellation afterwards", async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => init?.method === "DELETE"
      ? new Response(null, { status: 204 }) : json({ id: "music_1", status: "queued" }, 202));
    const { client, requests } = harness([{ id: "music", models: ["m"], services: ["oai"], fetch }]);
    const ctrl = new AbortController();
    const onProgress = vi.fn();
    const sleep = vi.fn(() => new Promise<void>(() => {}));
    const pending = client.requestMusic("room", { model: "m" }, { signal: ctrl.signal, onProgress, sleep });
    const assertion = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(sleep).toHaveBeenCalled());
    ctrl.abort();
    await assertion;
    expect(requests()).toHaveLength(1);
    expect((await client.deleteJob(onProgress.mock.calls[0][0].job)).status).toBe(204);
    expect(requests().map(r => r.msg.method)).toEqual(["POST", "DELETE"]);
  });

  it("interrupts a pending media content window and keeps its job available for explicit cancellation", async () => {
    let finishContent!: (response: Response) => void;
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return json({ id: "music_1", status: "completed" }, 202);
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      return new Promise<Response>(resolve => { finishContent = resolve; });
    });
    const { client, requests } = harness([{ id: "music", models: ["m"], services: ["oai"], fetch }]);
    const ctrl = new AbortController();
    const onProgress = vi.fn();
    const pending = client.requestMusic("room", { model: "m" }, { signal: ctrl.signal, onProgress });
    const assertion = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(finishContent).toBeTypeOf("function"));
    ctrl.abort();
    await assertion;
    expect(requests().map(r => r.msg.method)).toEqual(["POST", "GET"]);
    finishContent(new Response(Uint8Array.of(7), { status: 206 }));
    await flushMicrotasks();
    expect((await client.deleteJob(onProgress.mock.calls[0][0].job)).status).toBe(204);
    expect(requests().map(r => r.msg.method)).toEqual(["POST", "GET", "DELETE"]);
  });

  it("rejects oversized high-level content rather than retaining a partial result", async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => init?.method === "POST"
      ? json({ id: "music_1", status: "completed" }, 202) : new Response(Uint8Array.of(1, 2, 3), { status: 206 }));
    const { client } = harness([{ id: "music", models: ["m"], services: ["oai"], fetch }]);
    await expect(client.requestMusic("room", { model: "m" }, { maxBytes: 2 })).rejects.toMatchObject({ code: "REQUEST_TOO_LARGE" });
  });

  it("surfaces media job failure without attempting a download or automatic deletion", async () => {
    const fetch = vi.fn(async () => json({ id: "music_1", status: "failed", error: { message: "generation failed" } }, 202));
    const { client, requests } = harness([{ id: "music", models: ["m"], services: ["oai"], fetch }]);
    await expect(client.requestMusic("room", { model: "m" })).rejects.toMatchObject({ code: "UPSTREAM_REQUEST_FAILED", message: "generation failed" });
    expect(requests().map(r => r.msg.method)).toEqual(["POST"]);
  });

  it("ignores repeated delivery of an already completed request id", async () => {
    const fetch = vi.fn(async () => json({ id: "video_1" }, 202));
    const { client, requests, peers } = harness([{ id: "p", models: ["m"], services: ["oai"], fetch }]);
    await client.createMediaJob("room", "videos", { body: '{"model":"m"}' });
    await flushMicrotasks();
    for (const request of requests()) peers.get("p")!.handleMessage("consumer", request.msg);
    await flushMicrotasks();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("inlines bounded URL-only image replies from configured artifact origins", async () => {
    const fetch = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) =>
      String(url).endsWith("/images/generations") ? json({ data: [{ url: "https://cdn.example.test/art.png" }] })
        : new Response(Uint8Array.of(1, 2, 255), { headers: { "content-type": "image/png" } }));
    const { client } = harness([{ id: "p", models: ["m"], services: ["oai"], fetch,
      resolve: () => ({ ...upstream, artifactOrigins: ["https://cdn.example.test"] }) }]);
    const reply = await client.generateImage("room", { model: "m", response_format: "b64_json" });
    expect(parse(reply).data[0].b64_json).toBe("AQL/");
    expect(fetch.mock.calls[1][1]?.headers).not.toHaveProperty("Authorization");
  });

  it("retries an explicit image response_format rejection once, retaining other fields", async () => {
    const fetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(init?.body as string);
      return Object.hasOwn(body, "response_format")
        ? new Response("Unsupported response_format", { status: 422 })
        : json({ data: [{ url: "data:image/png;BASE64,AQL/" }] });
    });
    const { client } = harness([{ id: "p", models: ["m"], services: ["oai"], fetch }]);
    const reply = await client.requestBytes("room", { path: "/images/generations",
      body: '{"model":"m","seed":9007199254740993,"response_format":"b64_json"}' });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][1]?.body).toContain('"seed":9007199254740993');
    expect(fetch.mock.calls[1][1]?.body).not.toContain("response_format");
    expect(parse(reply).data).toEqual([{ b64_json: "AQL/" }]);
  });

  it("returns a bounded 502 response when the image result exceeds the room cap", async () => {
    const fetch = vi.fn(async () => new Response(new Uint8Array(MAX_OAI_BYTES + 1)));
    const { client } = harness([{ id: "p", models: ["m"], services: ["oai"], fetch }]);
    const response = await client.generateImage("room", { model: "m" });
    expect(response.status).toBe(502);
    expect(parse(response).error.code).toBe("response_too_large");
  });
});
