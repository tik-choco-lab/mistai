// tc-translate/lib/network.ts, scoped to the host's shared node factory.
import { ConsumerClient, type ConsumerClientOptions } from './client.js';
import type { ConsumerRequestOptions } from './consumer.js';
import { OaiTunnelClient, type OaiTunnelRequestInit } from './tunnel.js';
import type { ChatMessage } from './protocol.js';
import type { MistNodeLike } from './node.js';
import { createModelCatalog, defaultModelCatalog, type ModelCatalog } from './model-catalog.js';
import { localStorageLlmConfigStore, type LlmConfigStore } from './llm-config.js';
import { randomId } from './id.js';
import { sharedNodeScopeId } from './shared-node.js';
import type { TtsRequestParams } from './voice-consumer.js';

export type NodeScope = (nodeId: string) => MistNodeLike;
export type RoomChatOptions = Pick<ConsumerRequestOptions, 'model' | 'reasoningEffort' | 'onDelta'>;
export interface RoomConsumers {
  nodeScope: NodeScope;
  nodeIdStorageKey: string;
  /** Explicit or already-initialized identity, if any. */
  readonly nodeId?: string;
  readonly catalog?: ModelCatalog;
  roomConsumer(roomId: string): ConsumerClient;
  disconnectRoom(roomId: string): void;
  /** Streaming llm_request chat. Prefer the options form; positional model/onDelta remain supported. */
  requestRoomChat(roomId: string, messages: ChatMessage[], modelOrOptions?: string | RoomChatOptions, onDelta?: (delta: string, full: string) => void): Promise<string>;
  requestRoomTts(roomId: string, params: TtsRequestParams): Promise<Blob>;
  requestRoomStt(roomId: string, params: { audio: Blob; model?: string; fileName?: string }): Promise<string>;
  requestRoomOpenAi(roomId: string, request: OaiTunnelRequestInit): ReturnType<OaiTunnelClient['request']>;
}

export interface RoomConsumersOptions extends Omit<ConsumerClientOptions, 'createNode'> {
  store?: LlmConfigStore;
  catalog?: ModelCatalog;
}

export function createRoomConsumers(nodeScope: NodeScope, options: RoomConsumersOptions = {}): RoomConsumers {
  return defaultRooms = buildRoomConsumers(nodeScope, options);
}

const roomScopeMetadata = new WeakMap<RoomConsumers, { options: RoomConsumersOptions; dispose(): void }>();
const catalogScopes = new WeakMap<ModelCatalog, { owner: RoomConsumers; scope: RoomConsumers }>();
function buildRoomConsumers(nodeScope: NodeScope, options: RoomConsumersOptions): RoomConsumers {
  const { store = options.catalog?.store ?? localStorageLlmConfigStore, catalog = store === localStorageLlmConfigStore ? defaultModelCatalog : createModelCatalog({ store }), ...clientOptions } = options;
  const consumers = new Map<string, ConsumerClient>();
  const tunnels = new Map<string, OaiTunnelClient>();
  const nodeIdStorageKey = options.nodeIdStorageKey ?? 'mistai-node-id-v1';
  // A non-local configuration scope must not read node identity from browser
  // storage either. Reuse an initialized shared identity or a host-supplied ID.
  let memoryNodeId: string | undefined;
  const result: RoomConsumers = {
    nodeScope, nodeIdStorageKey, catalog,
    get nodeId() { return options.nodeId ?? sharedNodeScopeId(nodeScope) ?? (store !== localStorageLlmConfigStore ? memoryNodeId ??= randomId() : undefined); },
    roomConsumer(roomId) {
      const room = roomId.trim();
      let client = consumers.get(room);
      if (!client) {
        client = new ConsumerClient({ requestTimeoutMs: 120_000, providerWaitTimeoutMs: 30_000, ...clientOptions, createNode: nodeScope, nodeIdStorageKey, get nodeId() { return result.nodeId; } });
        consumers.set(room, client);
        client.onStatusChange(status => { if (status.phase === 'connected') catalog.cacheRoomModels(room, status.models ?? []); });
      }
      return client;
    },
    disconnectRoom(roomId) { const room = roomId.trim(); consumers.get(room)?.disconnect(); tunnels.get(room)?.disconnect(); },
    requestRoomChat(room, messages, modelOrOptions, onDelta) {
      const options = typeof modelOrOptions === 'object' ? modelOrOptions : { model: modelOrOptions, onDelta };
      return result.roomConsumer(room).requestChat(room.trim(), messages, options);
    },
    requestRoomTts(room, params) {
      // Apply the shared voice speed once at the app-facing room entry point.
      // A caller (including one using resolveVoice) can always override it.
      const config = store.get();
      const speed = params.speed ?? config?.tts?.speed;
      return result.roomConsumer(room).requestTts(room.trim(), { ...params, speed });
    },
    requestRoomStt(room, params) { return result.roomConsumer(room).requestStt(room.trim(), params); },
    requestRoomOpenAi(roomId, request) {
      const room = roomId.trim();
      let client = tunnels.get(room);
      if (!client) { client = new OaiTunnelClient({ createNode: nodeScope, nodeIdStorageKey, nodeId: result.nodeId }); tunnels.set(room, client); }
      return client.request(room, request);
    },
  };
  roomScopeMetadata.set(result, { options, dispose() {
    consumers.forEach(client => client.disconnect()); tunnels.forEach(client => client.disconnect());
    consumers.clear(); tunnels.clear();
  } });
  return result;
}

let defaultRooms: RoomConsumers | undefined;
/** With a catalog, isolate discovery from a differently configured host scope. */
export function getRoomConsumers(catalog?: ModelCatalog): RoomConsumers {
  const owner = defaultRooms ?? createRoomConsumers(() => { throw new Error('Call createRoomConsumers(nodeScope) before joining rooms.'); });
  if (!catalog || catalog === defaultModelCatalog || owner.catalog?.store === catalog.store) return owner;
  const previous = catalogScopes.get(catalog);
  if (previous?.owner === owner) return previous.scope;
  if (previous) roomScopeMetadata.get(previous.scope)?.dispose();
  const scope = buildRoomConsumers(owner.nodeScope, {
    ...roomScopeMetadata.get(owner)?.options,
    store: catalog.store, catalog, nodeId: owner.nodeId,
  });
  catalogScopes.set(catalog, { owner, scope });
  return scope;
}
/** Disconnect only a catalog's private discovery consumers, never the host's scope. */
export function releaseRoomConsumersForCatalog(catalog: ModelCatalog): void {
  const entry = catalogScopes.get(catalog);
  if (entry) { roomScopeMetadata.get(entry.scope)?.dispose(); catalogScopes.delete(catalog); }
}
export const roomConsumer = (room: string, catalog?: ModelCatalog) => getRoomConsumers(catalog).roomConsumer(room);
export const disconnectRoom = (room: string) => getRoomConsumers().disconnectRoom(room);
export const requestRoomChat: RoomConsumers['requestRoomChat'] = (...args) => getRoomConsumers().requestRoomChat(...args);
export const requestRoomTts: RoomConsumers['requestRoomTts'] = (...args) => getRoomConsumers().requestRoomTts(...args);
export const requestRoomStt: RoomConsumers['requestRoomStt'] = (...args) => getRoomConsumers().requestRoomStt(...args);
export const requestRoomOpenAi: RoomConsumers['requestRoomOpenAi'] = (...args) => getRoomConsumers().requestRoomOpenAi(...args);
export type { ConsumerStatus, ConsumerStatusListener } from './client.js';
