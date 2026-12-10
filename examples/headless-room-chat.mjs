// Headless check: one provider and one consumer exchange a streamed room chat
// with no UI, no network and no API key.
//
//   npm run build && node examples/headless-room-chat.mjs
//
// Prints `OK headless room chat` and exits 0 on success, exits 1 otherwise.
// The in-memory `bus` below stands in for mistlib. In an app, replace
// `bus.createNode` with your pinned mistlib `MistNode` factory and the stub
// `callLlm` with `streamChatCompletion` against an OpenAI-compatible endpoint.
import { ConsumerClient, EVENT_PEER_CONNECTED, EVENT_RAW, Network, ProviderService } from '@tik-choco/mistai';

const ROOM = 'demo';

/** Minimal MistNodeLike transport: every node that joins a room sees the others. */
function createBus() {
  const nodes = new Map();
  const later = fn => setTimeout(fn, 0);
  return {
    createNode(id) {
      const node = {
        id, rooms: new Set(), handler: null,
        async init() {},
        onEvent(handler) { node.handler = handler; },
        joinRoom(room) {
          node.rooms.add(room);
          for (const other of nodes.values()) {
            if (other === node || !other.rooms.has(room)) continue;
            later(() => other.handler?.(EVENT_PEER_CONNECTED, id, null, room));
            later(() => node.handler?.(EVENT_PEER_CONNECTED, other.id, null, room));
          }
        },
        leaveRoom(room) { if (room) node.rooms.delete(room); else node.rooms.clear(); },
        sendMessage(toId, payload, _delivery, room = [...node.rooms][0]) {
          for (const other of nodes.values()) {
            if (other === node || !other.rooms.has(room) || (toId && toId !== other.id)) continue;
            const bytes = payload.slice();
            later(() => other.handler?.(EVENT_RAW, id, bytes, room));
          }
        },
      };
      nodes.set(id, node);
      return node;
    },
  };
}

// Stub model: streams "echo: <last user message>" in two deltas.
async function callLlm(messages, _model, onDelta) {
  const reply = `echo: ${messages.at(-1)?.content ?? ''}`;
  const half = Math.ceil(reply.length / 2);
  onDelta(reply.slice(0, half));
  onDelta(reply.slice(half));
  return reply;
}

async function main() {
  const bus = createBus();

  // Provider: announce chat on every connection and answer llm_request.
  const hello = { v: 1, type: 'provider_hello', models: ['echo'], services: ['chat'] };
  let provider;
  const providerNet = new Network({
    createNode: bus.createNode, nodeId: 'provider-node',
    callbacks: {
      onPeerConnected: peer => providerNet.send(peer, hello),
      onMessage: (from, msg) => {
        if (msg.type === 'consumer_hello') providerNet.send(from, hello);
        else void provider.handleMessage(from, msg);
      },
    },
  });
  provider = new ProviderService((to, msg) => providerNet.send(to, msg), callLlm);
  await providerNet.join(ROOM);

  // Consumer: join the same room and stream one reply.
  const consumer = new ConsumerClient({ createNode: bus.createNode, nodeId: 'consumer-node' });
  await consumer.connect(ROOM);
  const deltas = [];
  const reply = await consumer.requestChat(ROOM, [{ role: 'user', content: 'hello mistai' }], {
    model: 'echo', onDelta: delta => deltas.push(delta),
  });
  console.log(`reply: ${reply} (${deltas.length} deltas)`);
  if (reply !== 'echo: hello mistai' || deltas.length < 2) throw new Error('unexpected reply');

  consumer.disconnect();
  providerNet.destroy();
  console.log('OK headless room chat');
}

const timer = setTimeout(() => { console.error('timed out after 10 s'); process.exit(1); }, 10_000);
main().then(() => { clearTimeout(timer); process.exit(0); }, error => {
  console.error(error);
  process.exit(1);
});
