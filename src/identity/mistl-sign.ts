// Signing primitives shared by mistl peer auth (peer-auth.ts) and signed
// capabilities (capability.ts). TypeScript port of mistl `src/wiresign.rs`
// (spec: .agents/mistl-follow/spec.md "Keys & signing").
//
// Canonical signing bytes = UTF-8 of JSON with ONLY the top-level `signature`
// removed and object keys sorted recursively; array order and `null` are
// preserved and unknown fields are signed too.
//
// Why not ./stableStringify.ts: it sorts keys by UTF-16 code unit, which
// differs from Rust's byte-wise `String` ordering (serde_json's BTreeMap)
// when supplementary-plane characters are involved. It also drops
// `undefined` silently. mistl wires need byte-wise order, so this file has
// its own serializer. String escaping and integer formatting of
// `JSON.stringify` match serde_json (escapes only `"`, `\\` and U+0000-001F,
// `\b\f\n\r\t` short forms, lowercase `\u00xx`, non-ASCII emitted raw).
import { ed25519PublicKeyFromDidKey, signBytesWithDidIdentity, verifyStringWithDid, isEd25519DidKey, type DidIdentity } from "./didKey.js";

/** External signer (HSM, extension, worker...) for an Ed25519 did:key. */
export interface PeerIdentitySigner {
  did: string;
  /** Returns the raw 64-byte Ed25519 signature over `payload`. */
  sign(payload: Uint8Array): Promise<Uint8Array>;
}

export type MistlSigningIdentity = DidIdentity | PeerIdentitySigner;

const encoder = new TextEncoder();

/** Byte-wise UTF-8 comparison (== Rust `str` Ord). */
export function compareUtf8(left: string, right: string): number {
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

function jsonString(value: string): string {
  // Rust strings are Unicode scalar values, not arbitrary UTF-16 code units.
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const low = value.charCodeAt(++i);
      if (!(low >= 0xdc00 && low <= 0xdfff)) throw new Error("unpaired surrogate in signed JSON");
    } else if (code >= 0xdc00 && code <= 0xdfff) throw new Error("unpaired surrogate in signed JSON");
  }
  return JSON.stringify(value);
}

/**
 * Canonical JSON (serde_json-compatible, keys sorted byte-wise). Throws on
 * values that have no JSON representation (undefined, functions, NaN,
 * Infinity, bigint) instead of silently dropping them, because a dropped
 * field would make the signed bytes differ from what the peer verifies.
 */
export function mistlCanonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return jsonString(value);
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new Error("non-finite number is not representable in signed JSON");
      // Rust's f64 Display never uses exponent notation. Stay within the
      // common exact integer / non-exponential decimal range.
      if ((Number.isInteger(value) && !Number.isSafeInteger(value)) ||
          (value !== 0 && Math.abs(value) < 1e-6)) {
        throw new Error("number outside the interoperable signed JSON range");
      }
      return JSON.stringify(Object.is(value, -0) ? 0 : value);
    case "object": {
      if (Array.isArray(value)) return `[${Array.from(value, (item) => mistlCanonicalJson(item)).join(",")}]`;
      if (!isPlainObject(value)) throw new Error("expected a JSON object");
      const entries = Object.entries(value as Record<string, unknown>).sort(([l], [r]) => compareUtf8(l, r));
      return `{${entries.map(([key, item]) => `${jsonString(key)}:${mistlCanonicalJson(item)}`).join(",")}}`;
    }
    default:
      throw new Error(`value of type ${typeof value} is not representable in signed JSON`);
  }
}

/** Canonical signing payload: top-level `signature` removed, rest canonicalized. */
export function mistlSigningPayload(message: Record<string, unknown>): string {
  const { signature: _signature, ...unsigned } = message;
  return mistlCanonicalJson(unsigned);
}

/** UTF-8 byte length of a string. */
export function utf8Length(value: string): number {
  return encoder.encode(value).length;
}

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

export function bytesToBase64UrlUnpadded(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += BASE64URL[b0 >> 2] + BASE64URL[((b0 & 3) << 4) | (b1 >> 4)];
    if (i + 1 < bytes.length) out += BASE64URL[((b1 & 15) << 2) | (b2 >> 6)];
    if (i + 2 < bytes.length) out += BASE64URL[b2 & 63];
  }
  return out;
}

/** Strict unpadded base64url decode; undefined on any malformed input. */
export function base64UrlUnpaddedToBytes(value: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) return undefined;
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of value) {
    buffer = (buffer << 6) | BASE64URL.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  // Non-canonical trailing bits (e.g. "AB" vs "AA" for one byte) are rejected.
  if ((buffer & ((1 << bits) - 1)) !== 0) return undefined;
  return new Uint8Array(out);
}

/** Ed25519 signature = 64 bytes = 86 unpadded base64url chars. */
export function isMistlSignature(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 86) return false;
  return base64UrlUnpaddedToBytes(value)?.length === 64;
}

/** Ed25519 did:key as used by mistl: `did:key:z6Mk…`, 56 chars. */
export function isMistlDid(value: unknown): value is string {
  return typeof value === "string" && value.length === 56 && isEd25519DidKey(value);
}

function isPeerIdentitySigner(identity: MistlSigningIdentity): identity is PeerIdentitySigner {
  return typeof (identity as PeerIdentitySigner).sign === "function";
}

/** Raw 64-byte Ed25519 signature by a stored or an external key. */
export async function signMistlBytes(identity: MistlSigningIdentity, payload: Uint8Array): Promise<Uint8Array> {
  if (!isPeerIdentitySigner(identity)) return signBytesWithDidIdentity(identity, payload);
  const signature = await identity.sign(payload);
  if (signature.length !== 64) throw new Error("PeerIdentitySigner must return a 64-byte Ed25519 signature");
  return signature;
}

/** Signs a canonical payload string; returns unpadded base64url. */
export async function signMistlPayload(identity: MistlSigningIdentity, payload: string): Promise<string> {
  return bytesToBase64UrlUnpadded(await signMistlBytes(identity, encoder.encode(payload)));
}

/** Returns `fields` plus `signature` over its canonical payload. */
export async function signMistlMessage<T extends Record<string, unknown>>(
  identity: MistlSigningIdentity,
  fields: T,
): Promise<T & { signature: string }> {
  const { signature: _drop, ...unsigned } = fields as Record<string, unknown>;
  if (!isMistlDid(identity.did) || unsigned.fromId !== identity.did) {
    throw new Error("wire fromId must match the signing identity DID");
  }
  const payload = mistlCanonicalJson(unsigned);
  const signature = await signMistlPayload(identity, payload);
  // Return the values actually signed, independent of mutation during an external sign().
  return { ...(JSON.parse(payload) as T), signature };
}

/** Verifies `message.signature` by `did` over the canonical payload. Never throws. */
export async function verifyMistlMessage(message: Record<string, unknown>, did: string): Promise<boolean> {
  if (!isMistlDid(did) || message.fromId !== did || !isMistlSignature(message.signature)) return false;
  try {
    return await verifyStringWithDid(did, mistlSigningPayload(message), message.signature);
  } catch {
    return false;
  }
}

async function sha256HexPrefix(input: Uint8Array<ArrayBuffer>, bytes: number): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("Web Crypto is not available");
  const digest = new Uint8Array(await subtle.digest("SHA-256", input));
  return Array.from(digest.subarray(0, bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Our own node id = lowercase hex of the first 8 bytes of SHA-256(UTF8(DID)).
 * To check a peer's id, use nodeIdMatchesDid(): peers may use the k1 form.
 */
export async function nodeIdForDid(did: string): Promise<string> {
  return sha256HexPrefix(encoder.encode(did), 8);
}

const BOUND_NODE_ID = /^k1[0-9a-f]{32}$/;
const BOUND_NODE_ID_DOMAIN = encoder.encode("mistlib/node-id/v1\0");

/**
 * mistlib's key-bound node id: "k1" + lowercase hex of the first 16 bytes of
 * SHA-256("mistlib/node-id/v1" || 0x00 || raw Ed25519 public key).
 */
async function boundNodeIdForDid(did: string): Promise<string | undefined> {
  const publicKey = ed25519PublicKeyFromDidKey(did);
  if (!publicKey) return undefined;
  const input = new Uint8Array(BOUND_NODE_ID_DOMAIN.length + publicKey.length);
  input.set(BOUND_NODE_ID_DOMAIN);
  input.set(publicKey, BOUND_NODE_ID_DOMAIN.length);
  return `k1${await sha256HexPrefix(input, 16)}`;
}

/**
 * Whether a peer's transport node id belongs to `did`. An id shaped like
 * k1 + 32 lowercase hex must equal the key-bound id, with no fallback to the
 * 64-bit form; anything else must equal nodeIdForDid(did).
 */
export async function nodeIdMatchesDid(nodeId: string, did: string): Promise<boolean> {
  return nodeId === await (BOUND_NODE_ID.test(nodeId) ? boundNodeIdForDid(did) : nodeIdForDid(did));
}

/** Every node id `did` may use: the 64-bit id first, then the key-bound one. */
export async function nodeIdsForDid(did: string): Promise<string[]> {
  const bound = await boundNodeIdForDid(did);
  return [await nodeIdForDid(did), ...(bound ? [bound] : [])];
}

/** 128-bit random as 32 lowercase hex chars (hello nonce / capability id). */
export function randomHex128(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && Object.prototype.toString.call(value) === "[object Object]";
}

/** Parses a wire (string / bytes / object) with a byte cap. undefined on failure. */
export function parseMistlWire(data: unknown, maxBytes: number): Record<string, unknown> | undefined {
  let text: string;
  if (typeof data === "string") text = data;
  else if (data instanceof Uint8Array) {
    if (data.length > maxBytes) return undefined;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    } catch {
      return undefined;
    }
  } else if (isPlainObject(data)) {
    try {
      text = mistlCanonicalJson(data);
    } catch {
      return undefined;
    }
  } else return undefined;
  if (utf8Length(text) > maxBytes) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
