import { describe, expect, it } from "vitest";
import { didKeyFromEd25519PublicKey } from "../identity/didKey.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex as hex, hexToBytes as fromHex } from "@noble/hashes/utils.js";
import { SESSION_PURPOSES, PeerSessionLinks, preferredSession, sessionPrologue, type SessionPurpose, type SessionReceived } from "../session/links.js";
// Copied unchanged from tik-choco-lab/protocol docs/data-contracts/test-vectors.
import vectors from "./vectors/auth-session-v1.json";


/** Every key in the vectors is a dummy: one byte repeated 32 times. */
function dummyIdentity(byte: number) {
  const secret = new Uint8Array(32).fill(byte);
  return { did: didKeyFromEd25519PublicKey(ed25519.getPublicKey(secret)), sign: async (payload: Uint8Array) => ed25519.sign(payload, secret) };
}

interface SessionInput {
  receiver: "initiator" | "responder"; room: string; self: string; peer: string; purpose?: string; sidHex?: string;
  dummySeedByte: number; dummyStaticByte: number; dummyEphemeralByte: number; incoming: string[];
}

function present(result: SessionReceived): Record<string, string> {
  switch (result.outcome) {
    case "reply": return { outcome: "reply", frameHex: hex(result.frame) };
    case "reset": return { outcome: "reset", ...(result.frame ? { frameHex: hex(result.frame) } : {}) };
    case "established": return { outcome: "established", peerDid: result.peer.did, handshakeHash: hex(result.handshakeHash),
      ...(result.frame ? { frameHex: hex(result.frame) } : {}) };
    case "message": return { outcome: "message", dataHex: hex(result.data) };
    case "dropped": return { outcome: "dropped", reason: result.reason };
    default: return { outcome: result.outcome };
  }
}

async function runSession(input: SessionInput) {
  const fill = { sid: () => fromHex(input.sidHex!), static: () => new Uint8Array(32).fill(input.dummyStaticByte),
    ephemeral: () => new Uint8Array(32).fill(input.dummyEphemeralByte) };
  const links = new PeerSessionLinks({ identity: dummyIdentity(input.dummySeedByte), node: input.self, purposes: SESSION_PURPOSES,
    randomBytes: (_length, use) => fill[use]() });
  const init = input.receiver === "initiator" ? links.initiate(input.room, input.peer, input.purpose as SessionPurpose, 0) : undefined;
  const results = [];
  for (const frame of input.incoming) results.push(present(await links.receive(input.room, input.peer, fromHex(frame), 0)));
  const accepted = results.some(result => result.outcome === "established") &&
    !results.some(result => ["dropped", "reset", "reset-received"].includes(result.outcome));
  return { accepted, ...(init ? { init: hex(init) } : {}), results };
}

function rejection(run: () => unknown) {
  try { return run(); } catch (error) { return { accepted: false, reason: (error as { reason?: string }).reason }; }
}

describe("auth-session-v1 shared vectors", () => {
  it("covers every kind of case", () => {
    expect(new Set(vectors.cases.map(c => c.kind))).toEqual(new Set(["session", "prologue", "preferred"]));
  });

  it.each(vectors.cases.map(c => [c.id, c] as const))("%s", async (_id, testCase) => {
    const input = testCase.input as never;
    if (testCase.kind === "session") {
      expect(await runSession(input)).toEqual(testCase.expected);
    } else if (testCase.kind === "prologue") {
      const { room, initiator, responder, purpose, sidHex } = input as Record<string, string>;
      expect(rejection(() => ({ accepted: true, prologueHex: hex(sessionPrologue(room, initiator, responder, purpose, fromHex(sidHex))) })))
        .toEqual(testCase.expected);
    } else {
      const { self, peer, nowMs, sessions } = input as { self: string; peer: string; nowMs: number; sessions: { initiated: boolean; establishedMs: number; sends: boolean }[] };
      const index = preferredSession(sessions.map(s => ({ initiated: s.initiated, established: s.establishedMs, sends: s.sends })), self, peer, nowMs);
      expect(index < 0 ? { accepted: false, reason: "no-session" } : { accepted: true, index }).toEqual(testCase.expected);
    }
  });
});
