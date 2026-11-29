import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { createSharedNodeScope } from '../shared-node.js';
import { createRoomConsumers, getRoomConsumers, releaseRoomConsumersForCatalog, requestRoomSttRaw } from '../rooms.js';
import { RoomProviderService, inboundTarget, resolveSharedTargets, roomOaiUpstream, ROOM_OAI_SERVICES, type VoiceListFetcher } from '../room-provider.js';
import { emptyLlmConfig, createProvider, patchProvider, createRoomProvider, saveLlmConfig, resolveVoice, createMemoryLlmConfigStore } from '../llm-config.js';
import { createModelCatalog } from '../model-catalog.js';
import { EVENT_RAW } from '../node.js';
import { encode, type SttRequestMsg } from '../protocol.js';
import { FakeMistNode, flushMicrotasks } from './fake-node.js';
beforeEach(()=>{const map=new Map<string,string>();vi.stubGlobal('localStorage',{getItem:(k:string)=>map.get(k)??null,setItem:(k:string,v:string)=>map.set(k,v)});});
afterEach(()=>vi.unstubAllGlobals());
function setup(){const config=emptyLlmConfig(),a=createProvider(config,'A'),b=createProvider(config,'B'),room=createRoomProvider(config,{roomId:'team'});patchProvider(config,a,{baseUrl:'https://a.test/v1',models:['raw']});patchProvider(config,b,{baseUrl:'https://b.test/v1',models:['raw']});config.defaultModel={providerId:a,model:'default'};return {config,a,b,room,shared:[{providerId:b,model:'raw'},{providerId:a,model:'raw'}]};}

it('room consumers write advertised models to the supplied catalog and inherit TTS speed from its store', async () => {
  const { config, room } = setup();
  config.tts = { providerId: room.id, model: 'network-auto', speed: 1.5 };
  const store = createMemoryLlmConfigStore(config), catalog = createModelCatalog({ store });
  const node = new FakeMistNode('peer'), rooms = createRoomConsumers(createSharedNodeScope(() => node), { catalog });
  const get = vi.spyOn(localStorage, 'getItem'), set = vi.spyOn(localStorage, 'setItem');
  const client = rooms.roomConsumer('team');
  try {
    await client.connect('team');
    node.emit(EVENT_RAW, 'provider', encode({ v: 1, type: 'provider_hello', models: ['room-model'], modelInfo: { 'room-model': { kind: 'speech', metered: true } }, services: ['tts'] }), 'team');
    expect(store.get()?.providers.find(p => p.id === room.id)?.models).toEqual(['room-model']);
    expect(catalog.status(room.id)?.phase).toBe('ok');
    expect(catalog.getModelInfo(room.id, 'room-model')).toEqual({ kind: 'speech', metered: true });
    expect(get).not.toHaveBeenCalled(); expect(set).not.toHaveBeenCalled();
    const request = vi.spyOn(client, 'requestTts').mockResolvedValue(new Blob());
    await rooms.requestRoomTts('team', { text: 'hello', extra: { instructions: 'softly' } });
    expect(request).toHaveBeenCalledWith('team', { text: 'hello', speed: 1.5, extra: { instructions: 'softly' } });
  } finally { rooms.disconnectRoom('team'); }
});

it('room STT helpers retain ordered extras and the raw/text return contracts', async () => {
  const node = new FakeMistNode('consumer'), rooms = createRoomConsumers(createSharedNodeScope(() => node));
  const audio = new Blob(['audio'], { type: 'audio/wav' });
  const extra: [string, string][] = [['response_format', 'text'], ['include[]', 'a'], ['include[]', 'b']];
  try {
    await rooms.roomConsumer('team').connect('team');
    node.emit(EVENT_RAW, 'provider', encode({ v: 1, type: 'provider_hello', services: ['stt'] }), 'team');
    const result = requestRoomSttRaw(' team ', { audio, fileName: 'clip.wav', extra });
    await flushMicrotasks();
    const req = node.sentMessages().find(s => s.msg?.type === 'stt_request')!.msg as SttRequestMsg;
    expect(req).toMatchObject({ extra, fileName: 'clip.wav' });
    node.emit(EVENT_RAW, 'provider', encode({ v: 1, type: 'stt_response', id: req.id, text: '', raw: { seq: 0, data: 'YQ==', last: true, contentType: 'text/plain' } }), 'team');
    expect(await result).toEqual({ body: new Uint8Array([97]), contentType: 'text/plain' });
    const legacy = rooms.requestRoomStt('team', { audio });
    await flushMicrotasks();
    const legacyReq = node.sentMessages().filter(s => s.msg?.type === 'stt_request').at(-1)!.msg as SttRequestMsg;
    expect(legacyReq).not.toHaveProperty('extra');
    node.emit(EVENT_RAW, 'provider', encode({ v: 1, type: 'stt_response', id: legacyReq.id, text: 'legacy' }), 'team');
    await expect(legacy).resolves.toBe('legacy');
  } finally { rooms.disconnectRoom('team'); }
});

it('room provider advertises metadata only for resolved shared models and rebroadcasts changes', async () => {
  const { config, a, b, room, shared } = setup();
  patchProvider(config, a, { models: ['raw', 'private'], modelInfo: { raw: { kind: 'chat' }, private: { kind: 'image' } } });
  patchProvider(config, b, { modelInfo: { raw: { kind: 'video', metered: true } } });
  const node = new FakeMistNode('provider'), consumers = createRoomConsumers(createSharedNodeScope(() => node));
  const options = { config, consumers, roomProvide: { [room.id]: { enabled: true, shared } } };
  const manager = new RoomProviderService(options);
  const hello = () => node.sentMessages().filter(s => s.msg?.type === 'provider_hello').at(-1)?.msg;
  try {
    await flushMicrotasks();
    expect(hello()).toMatchObject({ models: ['raw'], modelInfo: { raw: { kind: 'video', metered: true } } });
    expect(hello()).not.toHaveProperty('modelInfo.private');
    patchProvider(config, b, { enabled: false });
    manager.update(options);
    expect(hello()).toMatchObject({ models: ['raw'], modelInfo: { raw: { kind: 'chat' } } });
    expect(hello()).not.toHaveProperty('modelInfo.raw.metered');
    patchProvider(config, a, { modelInfo: {} });
    manager.update(options);
    expect(hello()).not.toHaveProperty('modelInfo');
  } finally { manager.destroy(); }
});

it('room provider uses the HTTP adapters for raw and legacy STT, and resolves TTS before merging extra', async () => {
  const { config, a, room } = setup();
  config.tts = { providerId: a, model: 'speech', voice: 'default', speed: 1.25 };
  config.stt = { providerId: a, model: 'whisper' };
  const node = new FakeMistNode('provider'), consumers = createRoomConsumers(createSharedNodeScope(() => node));
  const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/audio/speech')) return new Response('audio', { headers: { 'content-type': 'audio/wav' } });
    const form = init.body as FormData;
    return form.get('response_format') === 'srt'
      ? new Response('abc', { headers: { 'content-type': 'text/plain; charset=utf-8' } })
      : new Response('{"text":"legacy"}', { headers: { 'content-type': 'application/json' } });
  });
  vi.stubGlobal('fetch', fetchFn);
  const manager = new RoomProviderService({ config, consumers, roomProvide: { [room.id]: { enabled: true, shared: [] } }, fetchVoices: async () => Array.from({ length: 80 }, (_, i) => `voice-${i}`) });
  try {
    await flushMicrotasks();
    expect(node.sentMessages().filter(s => s.msg?.type === 'provider_hello').at(-1)?.msg).toMatchObject({ voices: Array.from({ length: 64 }, (_, i) => `voice-${i}`) });
    node.emit(EVENT_RAW, 'consumer', encode({ v: 1, type: 'tts_request', id: 'speech', text: 'hello', model: 'ignored', voice: 'selected', extra: { model: 'ignored', input: 'ignored', voice: { id: 'custom' }, instructions: 'softly', speed: 4 } }), 'team');
    await vi.waitFor(() => expect(node.sentMessages().some(s => s.msg?.type === 'tts_response' && s.msg.id === 'speech')).toBe(true));
    expect(JSON.parse(fetchFn.mock.calls[0][1].body as string)).toEqual({ model: 'speech', input: 'hello', voice: { id: 'custom' }, instructions: 'softly', speed: 1.25, response_format: 'mp3' });
    expect(fetchFn.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    const extra: [string, string][] = [['response_format', 'srt'], ['include[]', 'a'], ['include[]', 'b']];
    node.emit(EVENT_RAW, 'consumer', encode({ v: 1, type: 'stt_request', id: 'raw', seq: 0, last: true, data: 'YQ==', mime: 'audio/wav', model: 'ignored', fileName: 'clip.wav', extra }), 'team');
    await vi.waitFor(() => expect(node.sentMessages().find(s => s.msg?.type === 'stt_response' && s.msg.id === 'raw')?.msg).toMatchObject({ text: '', raw: { seq: 0, last: true, data: 'YWJj', contentType: 'text/plain; charset=utf-8' } }));
    const form = fetchFn.mock.calls[1][1].body as FormData;
    expect(form.get('model')).toBe('whisper');
    expect((form.get('file') as File).name).toBe('clip.wav');
    expect([...form.entries()].slice(2)).toEqual(extra);
    expect(fetchFn.mock.calls[1][1].signal).toBeInstanceOf(AbortSignal);
    node.emit(EVENT_RAW, 'consumer', encode({ v: 1, type: 'stt_request', id: 'legacy', seq: 0, last: true, data: 'YQ==', mime: 'audio/wav' }), 'team');
    await vi.waitFor(() => expect(node.sentMessages().find(s => s.msg?.type === 'stt_response' && s.msg.id === 'legacy')?.msg).toEqual({ v: 1, type: 'stt_response', id: 'legacy', text: 'legacy' }));
  } finally { manager.destroy(); }
});

it('room provider enforces one inference limiter across chat and voice', async () => {
  const { config, a, room, shared } = setup();
  config.tts = { providerId: a, model: 'speech' };
  const node = new FakeMistNode('provider'), consumers = createRoomConsumers(createSharedNodeScope(() => node));
  const pending: { url: string; resolve: (response: Response) => void }[] = [];
  const fetchFn = vi.fn((url: string) => new Promise<Response>(resolve => pending.push({ url, resolve })));
  vi.stubGlobal('fetch', fetchFn);
  const manager = new RoomProviderService({ config, consumers, roomProvide: { [room.id]: { enabled: true, shared } }, fetchVoices: async () => [] });
  const chat = (id: string) => node.emit(EVENT_RAW, 'consumer', encode({ v: 1, type: 'llm_request', id, model: 'raw', messages: [{ role: 'user', content: 'hi' }] }), 'team');
  const speech = (id: string) => node.emit(EVENT_RAW, 'consumer', encode({ v: 1, type: 'tts_request', id, text: 'hello' }), 'team');
  const release = () => pending.splice(0).forEach(({ url, resolve }) => resolve(url.endsWith('/audio/speech')
    ? new Response('audio', { headers: { 'content-type': 'audio/wav' } })
    : new Response('{"choices":[{"message":{"content":"ok"}}]}', { headers: { 'content-type': 'application/json' } })));
  try {
    await flushMicrotasks();
    chat('chat'); speech('voice'); chat('blocked'); speech('blocked-voice');
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(node.sentMessages().filter(s => s.msg?.type === 'llm_error' || s.msg?.type === 'voice_error').map(s => s.msg)).toMatchObject([
      { type: 'llm_error', id: 'blocked', code: 'request_rejected' }, { type: 'voice_error', id: 'blocked-voice' },
    ]);
    release();
    await vi.waitFor(() => expect(node.sentMessages().filter(s => s.msg?.type === 'llm_response_done' || s.msg?.type === 'tts_response')).toHaveLength(2));
    chat('next');
    expect(fetchFn).toHaveBeenCalledTimes(3);
    release();
    await vi.waitFor(() => expect(node.sentMessages().some(s => s.msg?.type === 'llm_response_done' && s.msg.id === 'next')).toBe(true));
  } finally { release(); manager.destroy(); }
});

it('private catalog discovery reuses the shared node and releases only its own room handle', async () => {
  const { config, room } = setup(), node = new FakeMistNode('peer');
  const host = createRoomConsumers(createSharedNodeScope(() => node));
  const hostClient = host.roomConsumer('team');
  const store = createMemoryLlmConfigStore(config), catalog = createModelCatalog({ store });
  await hostClient.connect('team');
  const privateScope = getRoomConsumers(catalog);
  const get = vi.spyOn(localStorage, 'getItem'), set = vi.spyOn(localStorage, 'setItem');
  try {
    expect(privateScope).not.toBe(host);
    expect(privateScope.nodeId).toBe(host.nodeId);
    await catalog.refresh(room.id, { force: true });
    expect(node.joinedRooms).toEqual(['team']);
    releaseRoomConsumersForCatalog(catalog);
    expect(node.leftRooms).toEqual([]);
    expect(hostClient.status.phase).toBe('searching');
    expect(get).not.toHaveBeenCalled(); expect(set).not.toHaveBeenCalled();
  } finally { releaseRoomConsumersForCatalog(catalog); host.disconnectRoom('team'); }
  expect(node.leftRooms).toEqual(['team']);
});

it('room provider voice advertisements use an injected fetcher', async () => {
  const { config, a, room } = setup();
  config.tts = { providerId: a, model: 'speech' };
  const node = new FakeMistNode('peer'), consumers = createRoomConsumers(createSharedNodeScope(() => node));
  const fetchVoices = vi.fn(async () => ['custom-voice']), defaultFetch = vi.fn();
  vi.stubGlobal('fetch', defaultFetch);
  const manager = new RoomProviderService({ config, consumers, roomProvide: { [room.id]: { enabled: true, shared: [] } }, fetchVoices });
  try {
    expect(fetchVoices).toHaveBeenCalledExactlyOnceWith(config.providers.find(p => p.id === a), { signal: expect.any(AbortSignal) });
    await flushMicrotasks();
    expect(node.sentMessages().some(sent => sent.msg?.type === 'provider_hello' && sent.msg.voices?.includes('custom-voice'))).toBe(true);
    expect(defaultFetch).not.toHaveBeenCalled();
  } finally { manager.destroy(); }
});

it('room voice advertisements abort obsolete requests and use the resolved HTTP provider', async () => {
  const { config, a, b, room } = setup();
  // An unusable TTS ref falls back to the configured default HTTP provider.
  config.tts = { providerId: 'missing', model: 'speech' };
  const node = new FakeMistNode('peer'), consumers = createRoomConsumers(createSharedNodeScope(() => node));
  const requests: { signal: AbortSignal; resolve: (voices: string[]) => void }[] = [];
  const fetchVoices = vi.fn<VoiceListFetcher>((_, { signal }) => new Promise(resolve => requests.push({ signal, resolve })));
  const options = { config, consumers, roomProvide: { [room.id]: { enabled: true, shared: [] } }, fetchVoices };
  const manager = new RoomProviderService(options);
  try {
    expect(fetchVoices).toHaveBeenLastCalledWith(config.providers.find(p => p.id === a), { signal: requests[0].signal });
    const next = structuredClone(config); next.tts = { providerId: b, model: 'speech' };
    manager.update({ ...options, config: next });
    expect(requests[0].signal.aborted).toBe(true);
    expect(fetchVoices).toHaveBeenLastCalledWith(next.providers.find(p => p.id === b), { signal: requests[1].signal });
    requests[0].resolve(['stale']); requests[1].resolve(['current']);
    await flushMicrotasks();
    expect(node.sentMessages().some(sent => sent.msg?.type === 'provider_hello' && sent.msg.voices?.includes('stale'))).toBe(false);
    expect(node.sentMessages().some(sent => sent.msg?.type === 'provider_hello' && sent.msg.voices?.includes('current'))).toBe(true);
    manager.update({ ...options, config: next, roomProvide: {} });
    expect(requests[1].signal.aborted).toBe(true);
  } finally { manager.destroy(); }
});

it('passes the same abort signal to the default voice endpoint and its fallback', async () => {
  const { config, a, room } = setup();
  config.tts = { providerId: a, model: 'speech' };
  const node = new FakeMistNode('peer'), consumers = createRoomConsumers(createSharedNodeScope(() => node));
  const fetchFn = vi.fn(async (_url: string, _init: RequestInit) => new Response('{}'));
  vi.stubGlobal('fetch', fetchFn);
  const manager = new RoomProviderService({ config, consumers, roomProvide: { [room.id]: { enabled: true, shared: [] } } });
  try {
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(2));
    const signal = fetchFn.mock.calls[0][1].signal;
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(fetchFn.mock.calls[0][0]).toBe('https://a.test/v1/audio/voices');
    expect(fetchFn.mock.calls[1][0]).toBe('https://a.test/v1/voices');
    expect(fetchFn.mock.calls[1][1].signal).toBe(signal);
    expect(signal?.aborted).toBe(false);
    manager.destroy();
    expect(signal?.aborted).toBe(true);
  } finally { manager.destroy(); }
});
it('keeps multiple consumers over one node, filters room events and scopes outbound messages',async()=>{
  const node=new FakeMistNode('peer');const init=vi.spyOn(node,'init');const rooms=createRoomConsumers(createSharedNodeScope(()=>node));const a=rooms.roomConsumer(' a '),b=rooms.roomConsumer('b');expect(rooms.roomConsumer('a')).toBe(a);expect(a).not.toBe(b);await Promise.all([a.connect('a'),b.connect('b')]);expect(init).toHaveBeenCalledTimes(1);expect(node.joinedRooms).toEqual(['a','b']);expect(node.sent.map(s=>s.roomId)).toEqual(['a','b']);
  node.emit(EVENT_RAW,'remote',encode({v:1,type:'provider_hello',models:['only-a'],services:['chat']}),'a');expect(a.status).toMatchObject({phase:'connected',models:['only-a']});expect(b.status.phase).toBe('searching');rooms.disconnectRoom(' a ');expect(a.status.phase).toBe('idle');expect(b.status.phase).toBe('searching');expect(node.leftRooms).toEqual(['a']);rooms.disconnectRoom('b');
});

it('room TTS sends shared speed, caller overrides and explicit format through ConsumerClient', async () => {
  const { config, room } = setup();
  config.tts = { providerId: room.id, model: 'network-auto', speed: 1.25 };
  saveLlmConfig(config);
  const node = new FakeMistNode('consumer');
  const rooms = createRoomConsumers(createSharedNodeScope(() => node));
  await rooms.roomConsumer('team').connect('team');
  node.emit(EVENT_RAW, 'provider', encode({ v: 1, type: 'provider_hello', services: ['tts'] }), 'team');
  try {
    for (const [index, params] of [
      { text: 'hello' },
      { text: 'hello', speed: 2, responseFormat: 'opus' },
      { text: 'hello', ...resolveVoice(config, 'tts')!, model: undefined },
      { text: 'hello', speed: 99, responseFormat: 'bad' },
    ].entries()) {
      const promise = rooms.requestRoomTts(' team ', params);
      await vi.waitFor(() => expect(node.sentMessages().filter(sent => sent.msg?.type === 'tts_request')).toHaveLength(index + 1));
      const msg = node.sentMessages().filter(sent => sent.msg?.type === 'tts_request').at(-1)!.msg!;
      expect(msg).toMatchObject({ type: 'tts_request', text: 'hello' });
      if (index === 3) expect(msg).not.toHaveProperty('speed');
      else expect(msg).toHaveProperty('speed', index === 1 ? 2 : 1.25);
      if (index === 1) expect(msg).toHaveProperty('response_format', 'opus');
      else expect(msg).not.toHaveProperty('response_format');
      node.emit(EVENT_RAW, 'provider', encode({ v: 1, type: 'tts_response', id: (msg as { id: string }).id, seq: 0, last: true, data: '', mime: 'audio/wav' }), 'team');
      expect((await promise).type).toBe('audio/wav');
    }
  } finally { rooms.disconnectRoom('team'); }
});

it('room TTS inherits shared speed even when the caller selects the room explicitly without a shared voice model', async () => {
  const config = emptyLlmConfig();
  config.tts = { model: '', speed: 1.75 };
  saveLlmConfig(config);
  const rooms = createRoomConsumers(() => new FakeMistNode('consumer'));
  const request = vi.spyOn(rooms.roomConsumer('team'), 'requestTts').mockResolvedValue(new Blob());
  await rooms.requestRoomTts('team', { text: 'hello' });
  expect(request).toHaveBeenCalledWith('team', { text: 'hello', speed: 1.75 });
});

it('room provider forwards speech hints, defaults omitted/invalid speed, and reports actual MIME', async () => {
  const { config, a, room } = setup();
  config.tts = { providerId: a, model: 'speech', voice: 'alloy', speed: 1.25 };
  const node = new FakeMistNode('provider'), consumers = createRoomConsumers(createSharedNodeScope(() => node));
  const fetchFn = vi.fn(async (url: string) => url.endsWith('/audio/speech')
    ? new Response('audio', { headers: { 'Content-Type': 'audio/wav' } })
    : new Response('{}', { headers: { 'Content-Type': 'application/json' } }));
  vi.stubGlobal('fetch', fetchFn);
  const manager = new RoomProviderService({ config, roomProvide: { [room.id]: { enabled: true, shared: [] } }, consumers });
  try {
    await flushMicrotasks();
    for (const [index, hints] of [{ speed: 2, response_format: 'opus' }, {}, { speed: 99, response_format: 'invalid' }].entries()) {
      const id = `speech-${index}`;
      node.emit(EVENT_RAW, 'consumer', encode({ v: 1, type: 'tts_request', id, text: 'hello', ...hints }), 'team');
      await vi.waitFor(() => expect(node.sentMessages().find(sent => sent.msg?.type === 'tts_response' && sent.msg.id === id)).toBeDefined());
      const [url, init] = fetchFn.mock.calls.filter(([url]) => url.endsWith('/audio/speech')).at(-1)! as unknown as [string, RequestInit];
      expect(url).toBe('https://a.test/v1/audio/speech');
      expect(JSON.parse(init.body as string)).toEqual({ model: 'speech', input: 'hello', voice: 'alloy', speed: index === 0 ? 2 : 1.25, response_format: index === 0 ? 'opus' : 'mp3' });
      expect(node.sentMessages().find(sent => sent.msg?.type === 'tts_response' && sent.msg.id === id)?.msg).toMatchObject({ mime: 'audio/wav' });
    }
    delete config.tts.speed;
    node.emit(EVENT_RAW, 'consumer', encode({ v: 1, type: 'tts_request', id: 'upstream-default', text: 'hello' }), 'team');
    await vi.waitFor(() => expect(node.sentMessages().find(sent => sent.msg?.type === 'tts_response' && sent.msg.id === 'upstream-default')).toBeDefined());
    expect(JSON.parse((fetchFn.mock.calls.filter(([url]) => url.endsWith('/audio/speech')).at(-1)! as unknown as [string, RequestInit])[1].body as string)).not.toHaveProperty('speed');
  } finally { manager.destroy(); }
});
it('waits for async room readiness, buffers early hellos and releases a canceled join after readiness',async()=>{
  const node=new FakeMistNode('peer');let ready!:()=>void;
  const asyncNode=Object.assign(node,{joinRoomAsync:vi.fn(()=>new Promise<void>(resolve=>{ready=resolve;}))});
  const scope=createSharedNodeScope(()=>asyncNode),a=scope('peer'),b=scope('peer');await Promise.all([a.init(),b.init()]);const joining=a.joinRoom('room');b.joinRoom('room');a.sendMessage(null,encode({v:1,type:'consumer_hello'}));expect(node.sent).toHaveLength(0);expect(asyncNode.joinRoomAsync).toHaveBeenCalledTimes(1);a.leaveRoom();b.leaveRoom();expect(node.leftRooms).toEqual([]);ready();await joining;await flushMicrotasks();expect(node.leftRooms).toEqual(['room']);expect(node.sent).toHaveLength(0);
});
it('first usable shared raw ID wins; labels do not route and room refs cannot loop',()=>{
  const {config,a,b,shared,room}=setup();expect(inboundTarget(config,shared,'raw')?.providerId).toBe(b);expect(()=>inboundTarget(config,shared,'B')).toThrow('model_not_shared');expect(inboundTarget(config,shared,'')?.model).toBe('default');config.defaultModel={providerId:room.id,model:'remote'};expect(inboundTarget(config,shared)?.providerId).toBe(b);patchProvider(config,b,{enabled:false});expect(inboundTarget(config,shared,'raw')?.providerId).toBe(a);expect(resolveSharedTargets(config,[{providerId:room.id,model:'remote'}])).toEqual([]);patchProvider(config,a,{enabled:false});expect(()=>inboundTarget(config,shared,'raw')).toThrow('model_not_shared');expect(inboundTarget(config,shared)).toBeNull();
});
it('empty share list allows only HTTP default fallback and does not pick an arbitrary model',()=>{
  const {config,room}=setup();expect(inboundTarget(config,[],'requested')?.model).toBe('default');config.defaultModel={providerId:room.id,model:'remote'};expect(inboundTarget(config,[])).toBeNull();
});
it('oai tunnel enforces the same allowlist, model rules and removes temperature',()=>{
  const {config,shared}=setup(),resolve=roomOaiUpstream(config,shared);expect(resolve('/audio/speech',{})).toBeNull();expect(()=>resolve('/chat/completions',{model:'unknown'})).toThrow('model_not_shared');const upstream=resolve('/chat/completions',{model:'raw'})!;expect(upstream.baseUrl).toBe('https://b.test/v1');expect(upstream.rewriteBody?.({model:'raw',temperature:.8,stream:true,reasoning_effort:'none'})).toEqual({model:'raw',stream:false,reasoning_effort:'none'});
});
it('provides independently in two rooms, rebroadcasts raw ids without rejoining, and emits model_not_shared on wire',async()=>{
  const {config,a,b,room,shared}=setup(),room2=createRoomProvider(config,{roomId:'other'}),node=new FakeMistNode('peer'),consumers=createRoomConsumers(createSharedNodeScope(()=>node));
  const roomProvide={ [room.id]:{enabled:true,shared},[room2.id]:{enabled:true,shared:[{providerId:a,model:'second'}]} };
  const manager=new RoomProviderService({config,roomProvide,consumers});await flushMicrotasks();expect(Object.values(manager.states).map(s=>s.status)).toEqual(['connected','connected']);expect(node.joinedRooms).toEqual(['team','other']);const hellos=node.sentMessages().filter(s=>s.msg?.type==='provider_hello').map(s=>s.msg);expect(hellos).toMatchObject([{models:['raw'],services:['chat',...ROOM_OAI_SERVICES]},{models:['second'],services:['chat',...ROOM_OAI_SERVICES]}]);
  node.emit(EVENT_RAW,'remote',encode({v:1,type:'llm_request',id:'bad',model:'unknown',messages:[{role:'user',content:'hi'}]}),'team');await flushMicrotasks();expect(node.sentMessages().find(s=>s.msg?.type==='llm_error')?.msg).toMatchObject({code:'model_not_shared'});
  const next={...roomProvide,[room.id]:{enabled:true,shared:[{providerId:b,model:'changed'}]}};manager.update({config,roomProvide:next,consumers});expect(node.joinedRooms).toEqual(['team','other']);expect(node.sentMessages().at(-1)?.msg).toMatchObject({type:'provider_hello',models:['changed']});patchProvider(config,room.id,{enabled:false});manager.update({config,roomProvide:next,consumers});expect(node.leftRooms).toEqual(['team']);expect(Object.keys(manager.states)).toEqual([room2.id]);manager.destroy();expect(node.leftRooms).toEqual(['team','other']);
});

it('forwards task effort upstream with streaming, using the live provider default for old consumers',async()=>{
  const {config,room,shared}=setup(),node=new FakeMistNode('provider'),consumers=createRoomConsumers(createSharedNodeScope(()=>node));
  const roomProvide={ [room.id]:{enabled:true,shared} };
  const fetchFn=vi.fn(async()=>new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}}));
  vi.stubGlobal('fetch',fetchFn);
  const manager=new RoomProviderService({config,roomProvide,consumers,reasoningEffort:'medium'});
  try {
    await flushMicrotasks();
    for(const [index,effort] of ['none','high','future-effort','',undefined].entries()) {
      const id=`effort-${index}`;
      node.emit(EVENT_RAW,'consumer',encode({v:1,type:'llm_request',id,model:'raw',messages:[{role:'user',content:'hi'}],...(effort!==undefined?{reasoning_effort:effort}:{})}),'team');
      await vi.waitFor(()=>expect(node.sentMessages().find(sent=>sent.msg?.type==='llm_response_done'&&sent.msg.id===id)).toBeDefined());
      const [url,init]=fetchFn.mock.calls.at(-1)! as unknown as [string,RequestInit];
      expect(url).toBe('https://b.test/v1/chat/completions');
      expect(JSON.parse(init.body as string)).toEqual({model:'raw',messages:[{role:'user',content:'hi'}],stream:true,reasoning_effort:effort??'medium'});
      const replies=node.sentMessages().filter(sent=>'id' in (sent.msg??{})&&(sent.msg as {id:string}).id===id).map(sent=>sent.msg);
      expect(replies).toEqual([{v:1,type:'llm_response_chunk',id,delta:'ok',seq:0},{v:1,type:'llm_response_done',id,content:'ok'}]);
    }
    manager.update({config,roomProvide,consumers,reasoningEffort:'low'});
    node.emit(EVENT_RAW,'consumer',encode({v:1,type:'llm_request',id:'updated',messages:[{role:'user',content:'hi'}]}),'team');
    await vi.waitFor(()=>expect(node.sentMessages().find(sent=>sent.msg?.type==='llm_response_done'&&sent.msg.id==='updated')).toBeDefined());
    expect(JSON.parse((fetchFn.mock.calls.at(-1)! as unknown as [string,RequestInit])[1].body as string).reasoning_effort).toBe('low');
    manager.update({config,roomProvide,consumers});
    node.emit(EVENT_RAW,'consumer',encode({v:1,type:'llm_request',id:'no-default',messages:[{role:'user',content:'hi'}]}),'team');
    await vi.waitFor(()=>expect(node.sentMessages().find(sent=>sent.msg?.type==='llm_response_done'&&sent.msg.id==='no-default')).toBeDefined());
    expect(JSON.parse((fetchFn.mock.calls.at(-1)! as unknown as [string,RequestInit])[1].body as string)).not.toHaveProperty('reasoning_effort');
  } finally {manager.destroy();}
});
