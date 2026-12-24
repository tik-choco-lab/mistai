import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoomConsumers } from '../rooms.js';
import { RoomProviderService, ROOM_OAI_SERVICES, roomOaiUpstream } from '../room-provider.js';
import { ProviderUsageMeter } from '../provider.js';
import { createSharedNodeScope } from '../shared-node.js';
import { createMemoryLlmConfigStore, createProvider, createRoomProvider, emptyLlmConfig, patchProvider } from '../llm-config.js';
import { createDidIdentity } from '../identity/didKey.js';
import { nodeIdForDid } from '../identity/mistl-sign.js';
import { createDidHello } from '../identity/peer-auth.js';
import { encodeCapabilityPresent, issueCapability } from '../identity/capability.js';
import { EVENT_PEER_DISCONNECTED, EVENT_RAW } from '../node.js';
import { encode, type ProtocolMessage } from '../protocol.js';
import { OaiTunnelClient } from '../tunnel.js';
import { createOaiRequestChunks } from '../oai-chunks.js';
import { resolveOaiEndpoint } from '../oai-endpoints.js';
import { FakeMistNode, SlowInitFakeMistNode, flushMicrotasks } from './fake-node.js';
import { SessionPeer } from './session-peer.js';

const encoder = new TextEncoder(), decoder = new TextDecoder();
const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const chat = (id: string, model = 'chat-model'): ProtocolMessage => ({ v: 1, type: 'llm_request', id, model, messages: [{ role: 'user', content: 'hi' }] });

function configForRoom() {
  const config = emptyLlmConfig();
  const text = createProvider(config, 'Text'), media = createProvider(config, 'Media');
  patchProvider(config, text, { baseUrl: 'https://text.test/v1', models: ['chat-model'], modelInfo: { 'chat-model': { kind: 'chat' } } });
  patchProvider(config, media, { baseUrl: 'https://media.test/v1', models: ['video-model'], modelInfo: { 'video-model': { kind: 'video' } } });
  const room = createRoomProvider(config, { roomId: 'team' });
  config.defaultModel = { providerId: text, model: 'chat-model' };
  const shared = [{ providerId: text, model: 'chat-model' }, { providerId: media, model: 'video-model' }];
  return { config, room, shared, roomProvide: { [room.id]: { enabled: true, shared } } };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Task K public integration', () => {
  it('uses endpoint context for kind-aware upstream resolution and preserves raw JSON', async () => {
    const { config, shared, roomProvide } = configForRoom();
    const resolve = roomOaiUpstream(config, shared);
    const policy = resolveOaiEndpoint('POST', '/videos');
    if (!policy.allowed) throw new Error('expected video policy');
    expect(resolve('/videos', undefined, { fromId: 'consumer', policy, model: 'video-model', contentType: 'multipart/form-data; boundary=x', streaming: false }))
      .toMatchObject({ baseUrl: 'https://media.test/v1', model: 'video-model' });
    expect(() => resolve('/images/generations', { model: 'video-model' })).toThrow('model_not_shared');
    expect(() => resolve('/chat/completions', { model: 'video-model' })).toThrow('model_not_shared');
    expect(resolve('/health', {})).toBeNull();
    const node = new FakeMistNode('provider');
    const consumers = createRoomConsumers(createSharedNodeScope(() => node), { nodeId: 'provider' });
    const calls = vi.fn(async (_url: string, _init: RequestInit) => json({ id: 'video_1', status: 'queued' }));
    vi.stubGlobal('fetch', calls);
    const manager = new RoomProviderService({ config, roomProvide, consumers });
    try {
      await flushMicrotasks();
      expect(node.sentMessages().find(s => s.msg?.type === 'provider_hello')?.msg).toMatchObject({ services: ['chat', ...ROOM_OAI_SERVICES] });
      const body = '{"model":"video-model","temperature":0.7,"prompt":"waves","seed":9007199254740993}';
      for (const msg of createOaiRequestChunks('create', encoder.encode(body), { method: 'POST', path: '/videos' })) node.emit(EVENT_RAW, 'consumer', encode(msg), 'team');
      await vi.waitFor(() => expect(node.sentMessages().some(m => m.msg?.type === 'oai_response' && m.msg.id === 'create')).toBe(true));
      expect(calls).toHaveBeenCalledOnce();
      expect(calls.mock.calls[0][0]).toBe('https://media.test/v1/videos');
      expect(calls.mock.calls[0][1].body).toBe(body);
    } finally { manager.destroy(); }
  });

  it('shares one limiter with OAI and aborts its upstream on peer disconnect or manager destroy', async () => {
    const { config, roomProvide } = configForRoom();
    const node = new FakeMistNode('provider'), consumers = createRoomConsumers(createSharedNodeScope(() => node), { nodeId: 'provider' });
    const requests: { signal?: AbortSignal | null; resolve: (reply: Response) => void }[] = [];
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
      requests.push({ signal: init.signal, resolve });
      init.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
    })));
    const manager = new RoomProviderService({ config, roomProvide, consumers });
    const oai = (id: string) => {
      for (const msg of createOaiRequestChunks(id, encoder.encode('{"model":"video-model"}'), { method: 'POST', path: '/videos' })) node.emit(EVENT_RAW, 'consumer', encode(msg), 'team');
    };
    try {
      await flushMicrotasks();
      node.emit(EVENT_RAW, 'consumer', encode(chat('chat')), 'team');
      oai('first');
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      oai('blocked');
      expect(node.sentMessages().find(s => s.msg?.type === 'oai_error' && s.msg.id === 'blocked')?.msg).toMatchObject({ code: 'request_rejected' });
      node.emit(EVENT_PEER_DISCONNECTED, 'consumer', null, 'team');
      expect(requests[1].signal?.aborted).toBe(true);
      requests[0].resolve(json({ choices: [{ message: { content: 'ok' } }] }));
      await flushMicrotasks();
      oai('second');
      await vi.waitFor(() => expect(requests).toHaveLength(3));
      manager.destroy();
      expect(requests[2].signal?.aborted).toBe(true);
    } finally { manager.destroy(); }
  });

  it('delegates every public room media operation to the same per-room tunnel', async () => {
    const rooms = createRoomConsumers(() => new FakeMistNode('consumer'), { nodeId: 'consumer' });
    const response = { status: 200, contentType: 'application/json', body: new Uint8Array(0) };
    const handle = { roomId: 'team', family: 'videos' as const, id: 'video_1', providerId: 'peer' };
    const requestBytes = vi.spyOn(OaiTunnelClient.prototype, 'requestBytes').mockResolvedValue(response);
    const requestStream = vi.spyOn(OaiTunnelClient.prototype, 'requestStream').mockResolvedValue({ ...response, body: new ReadableStream() });
    const create = vi.spyOn(OaiTunnelClient.prototype, 'createMediaJob').mockResolvedValue({ response, job: handle });
    const get = vi.spyOn(OaiTunnelClient.prototype, 'getJob').mockResolvedValue(response);
    const list = vi.spyOn(OaiTunnelClient.prototype, 'listJobs').mockResolvedValue(response);
    const remove = vi.spyOn(OaiTunnelClient.prototype, 'deleteJob').mockResolvedValue(response);
    const download = vi.spyOn(OaiTunnelClient.prototype, 'downloadJob').mockImplementation(async function* () { yield new Uint8Array([42]); });
    const disconnect = vi.spyOn(OaiTunnelClient.prototype, 'disconnect');
    try {
      const req = { path: '/models', method: 'GET' as const };
      expect(await rooms.requestBytes(' team ', req)).toBe(response);
      await rooms.requestStream('team', req);
      expect(await rooms.createMediaJob('team', 'videos', { model: 'video-model' })).toMatchObject({ job: handle });
      await rooms.getJob(handle); await rooms.listJobs('team', 'videos'); await rooms.deleteJob(handle);
      expect(await rooms.downloadJob(handle).next()).toEqual({ value: new Uint8Array([42]), done: false });
      expect(requestBytes).toHaveBeenCalledWith('team', req);
      for (const spy of [requestStream, create, get, list, remove, download]) expect(spy.mock.instances[0]).toBe(requestBytes.mock.instances[0]);
      rooms.disconnectRoom('team');
      expect(disconnect.mock.instances[0]).toBe(requestBytes.mock.instances[0]);
    } finally { rooms.disconnectRoom('team'); }
  });

  it('uses DID identity in non-local room scopes and rediscovers after presenting held capability', async () => {
    const [holder, issuer] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const [holderNode, issuerNode] = await Promise.all([nodeIdForDid(holder.did), nodeIdForDid(issuer.did)]);
    const now = Date.now();
    const cap = await issueCapability({ identity: issuer, aud: holder.did, nbf: now, exp: now + 60_000 });
    const node = new FakeMistNode(holderNode), createNode = vi.fn(() => node), onCapabilitySent = vi.fn();
    const rooms = createRoomConsumers(createSharedNodeScope(createNode), { store: createMemoryLlmConfigStore(emptyLlmConfig()), peerAuth: { identity: holder, capabilities: [cap], onCapabilitySent } });
    try {
      expect(rooms.nodeId).toBeUndefined();
      await rooms.roomConsumer('team').connect('team');
      expect(createNode).toHaveBeenCalledWith(holderNode);
      expect(rooms.nodeId).toBe(holderNode);
      const hello = await createDidHello({ identity: issuer, room: 'team', node: issuerNode, re: false, now });
      node.emit(EVENT_RAW, issuerNode, JSON.stringify(hello), 'team');
      await vi.waitFor(() => expect(onCapabilitySent).toHaveBeenCalledWith(issuerNode, cap));
      await vi.waitFor(() => {
        const sent = node.sent.filter(s => s.toId === issuerNode).map(s => JSON.parse(decoder.decode(s.payload)));
        const present = sent.findIndex(s => s.t === 'mistl-cap-present-v1');
        expect(present).toBeGreaterThanOrEqual(0);
        expect(sent.slice(present + 1)).toContainEqual({ v: 1, type: 'consumer_hello' });
      });
    } finally { rooms.disconnectRoom('team'); }
  });

  it('forwards DID options through the public OAI room entry point before a chat session exists', async () => {
    const identity = await createDidIdentity(), id = await nodeIdForDid(identity.did);
    const node = new FakeMistNode(id), createNode = vi.fn(() => node);
    const rooms = createRoomConsumers(createSharedNodeScope(createNode), { store: createMemoryLlmConfigStore(emptyLlmConfig()), peerAuth: { identity } });
    try {
      const pending = rooms.requestBytes('team', { path: '/models', method: 'GET' });
      const rejected = expect(pending).rejects.toMatchObject({ code: 'PROVIDER_DISCONNECTED' });
      await vi.waitFor(() => expect(node.sent.some(s => JSON.parse(decoder.decode(s.payload)).t === 'mistl-did-hello-v1')).toBe(true));
      expect(createNode).toHaveBeenCalledWith(id);
      expect(rooms.nodeId).toBe(id);
      rooms.disconnectRoom('team');
      await rejected;
    } finally { rooms.disconnectRoom('team'); }
  });

  it('forwards provider wait options to the public OAI room client', async () => {
    vi.useFakeTimers();
    const rooms = createRoomConsumers(() => new FakeMistNode('consumer'), { nodeId: 'consumer', providerWaitTimeoutMs: 21 });
    try {
      const pending = rooms.requestBytes('team', { path: '/models', method: 'GET' });
      const rejected = expect(pending).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND' });
      await vi.advanceTimersByTimeAsync(21);
      await rejected;
    } finally { rooms.disconnectRoom('team'); vi.useRealTimers(); }
  });

  it('settles a room chat request immediately when a pending join is disconnected', async () => {
    const node = new SlowInitFakeMistNode('consumer');
    const rooms = createRoomConsumers(() => node, { nodeId: 'consumer' });
    const pending = rooms.requestRoomChat('team', [{ role: 'user', content: 'hi' }], { strictModel: true, retry: false });
    const rejected = expect(pending).rejects.toMatchObject({ code: 'PROVIDER_DISCONNECTED' });
    rooms.disconnectRoom('team');
    await rejected;
    node.releaseInit();
    await flushMicrotasks();
    expect(node.joinedRooms).toEqual([]);
    expect(rooms.roomConsumer('team').status).toEqual({ phase: 'idle' });
  });

  it('enforces a verified capability and separate peer/cap quotas across chat and OAI', async () => {
    const { config, roomProvide } = configForRoom();
    const [provider, holder] = await Promise.all([createDidIdentity(), createDidIdentity()]);
    const [providerNode, holderNode] = await Promise.all([nodeIdForDid(provider.did), nodeIdForDid(holder.did)]);
    const now = Date.now();
    const cap = await issueCapability({ identity: provider, aud: holder.did, nbf: now, exp: now + 60_000, lim: { period: 'total', max_requests: 1 } });
    const node = new FakeMistNode(providerNode), consumers = createRoomConsumers(createSharedNodeScope(() => node), { peerAuth: { identity: provider } });
    const fetchFn = vi.fn(async () => json({ choices: [{ message: { content: 'ok' } }] }));
    vi.stubGlobal('fetch', fetchFn);
    const options = { config, roomProvide, consumers, authorizationPolicy: { mode: 'allowlist' as const, limits: { max_requests: 10 } } };
    const manager = new RoomProviderService(options);
    const send = (peer: string, msg: ProtocolMessage) => node.emit(EVENT_RAW, peer, encode(msg), 'team');
    const message = (id: string) => node.sentMessages().find(s => s.msg && 'id' in s.msg && s.msg.id === id)?.msg;
    try {
      await vi.waitFor(() => expect(Object.values(manager.states)[0]).toMatchObject({ status: 'connected', ownNodeId: providerNode }));
      send('anonymous', { v: 1, type: 'consumer_hello' });
      send('anonymous', chat('anonymous-request'));
      await vi.waitFor(() => expect(message('anonymous-request')).toMatchObject({ type: 'llm_error', code: 'forbidden' }));
      for (const msg of createOaiRequestChunks('anonymous-oai', encoder.encode('{"model":"video-model"}'), { method: 'POST', path: '/videos' })) send('anonymous', msg);
      expect(message('anonymous-oai')).toMatchObject({ type: 'oai_error', code: 'forbidden' });
      expect(node.sentMessages().filter(s => s.msg?.type === 'provider_hello')).toHaveLength(0);
      expect(fetchFn).not.toHaveBeenCalled();
      const peer = await SessionPeer.create(holder, node, 'team');
      const answer = (id: string) => peer.messages().filter(msg => msg.id === id).at(-1);
      await peer.hello();
      await Promise.all([peer.open('ai'), peer.open('capability')]);
      await peer.send('capability', encodeCapabilityPresent(cap));
      await peer.send('ai', { v: 1, type: 'consumer_hello' });
      await vi.waitFor(() => expect(peer.messages().some(msg => msg.type === 'provider_hello')).toBe(true));
      // Somebody else states the holder's node id.
      send(holderNode, chat('forged'));
      await peer.send('ai', chat('authorized'));
      await vi.waitFor(() => expect(answer('authorized')).toMatchObject({ type: 'llm_response_done' }));
      expect(answer('forged')).toBeUndefined();
      expect(message('forged')).toBeUndefined();
      for (const msg of createOaiRequestChunks('over-limit', encoder.encode('{"model":"video-model"}'), { method: 'POST', path: '/videos' })) await peer.send('ai', msg);
      await vi.waitFor(() => expect(answer('over-limit')).toMatchObject({ type: 'oai_error', code: 'usage_limit_exceeded' }));
      manager.update({ ...options, authorizationPolicy: { ...options.authorizationPolicy, deny: [{ subject: holder.did }] } });
      await peer.send('ai', chat('denied'));
      await vi.waitFor(() => expect(answer('denied')).toMatchObject({ type: 'llm_error', code: 'forbidden' }));
      expect(fetchFn).toHaveBeenCalledOnce();
    } finally { manager.destroy(); }
  });

  it('atomically reserves peer and capability limits and resets UTC periods', () => {
    const meter = new ProviderUsageMeter();
    const now = Date.UTC(2026, 10, 29);
    const peer = { id: 'node:p', limits: { max_requests: 2, max_output_chars: 2 } };
    const cap = { id: 'cap:c', limits: { max_requests: 1, period: 'total' as const } };
    meter.reserve([peer, cap], now)(1);
    expect(() => meter.reserve([peer, cap], now)).toThrow('Usage limit exceeded');
    meter.reserve([peer], now)(1);
    expect(() => meter.reserve([peer], now)).toThrow('Usage limit exceeded');
    expect(() => meter.reserve([peer], now + 86_400_000)).not.toThrow();
    expect(() => meter.reserve([cap], now + 86_400_000)).toThrow('Usage limit exceeded');
  });

  it('shares actual OAI output usage with room voice and chat admission', async () => {
    const { config, roomProvide, shared } = configForRoom();
    config.stt = { providerId: shared[0].providerId, model: 'whisper' };
    const node = new FakeMistNode('provider');
    const consumers = createRoomConsumers(createSharedNodeScope(() => node), { nodeId: 'provider' });
    const fetchFn = vi.fn(async (url: string) => url.endsWith('/audio/transcriptions')
      ? json({ text: '猫' }) : json({ choices: [{ message: { content: 'a😀' } }] }));
    vi.stubGlobal('fetch', fetchFn);
    const manager = new RoomProviderService({ config, roomProvide, consumers, authorizationPolicy: { limits: { max_requests: 10, max_output_chars: 3 } } });
    const send = (msg: ProtocolMessage) => node.emit(EVENT_RAW, 'consumer', encode(msg), 'team');
    const stt = { v: 1, type: 'stt_request', id: 'stt', seq: 0, last: true, data: 'YQ==', mime: 'audio/wav' } as const;
    const message = (id: string) => node.sentMessages().find(s => s.msg && 'id' in s.msg && s.msg.id === id)?.msg;
    try {
      await flushMicrotasks();
      send({ ...stt, id: 'invalid', seq: 1 });
      await vi.waitFor(() => expect(message('invalid')).toMatchObject({ type: 'voice_error' }));
      for (const msg of createOaiRequestChunks('decision', encoder.encode('{"model":"chat-model"}'), { method: 'POST', path: '/systemone' })) send(msg);
      await vi.waitFor(() => expect(message('decision')).toMatchObject({ type: 'oai_error', code: 'usage_limit_exceeded' }));
      for (const msg of createOaiRequestChunks('oai', encoder.encode('{"model":"chat-model"}'), { method: 'POST', path: '/chat/completions' })) send(msg);
      await vi.waitFor(() => expect(message('oai')).toMatchObject({ type: 'oai_response' }));
      send(stt);
      await vi.waitFor(() => expect(message('stt')).toMatchObject({ type: 'stt_response', text: '猫' }));
      send(chat('over-limit'));
      await vi.waitFor(() => expect(message('over-limit')).toMatchObject({ type: 'llm_error', code: 'usage_limit_exceeded' }));
      expect(fetchFn).toHaveBeenCalledTimes(2);
    } finally { manager.destroy(); }
  });
});
