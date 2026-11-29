// Chunked base64 helpers for shuttling audio over the JSON wire protocol.
// The mist reliable data channel is only safe for ~16KB per message
// (HAVE_CHUNK_SIZE in mistlib), so audio is base64-encoded and split into
// sub-chunks that fit under that ceiling. The channel is ordered, so the
// receiver reassembles by concatenating chunks in seq order.
//
// Ported from tc-translate/src/lib/mistllm/base64.ts. blobToBase64 is
// implemented with a manual base64 encoder (instead of FileReader/btoa) so it
// works identically in browsers and plain Node.

export const VOICE_CHUNK_SIZE = 12 * 1024; // base64 chars per wire message

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Encodes raw bytes to standard base64 (with padding), independent of Blob/atob/btoa. */
export function bytesToBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : undefined;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : undefined;
    out += B64_ALPHABET[b0 >> 2];
    out += B64_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)];
    out += b1 === undefined ? "=" : B64_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)];
    out += b2 === undefined ? "=" : B64_ALPHABET[b2 & 0x3f];
  }
  return out;
}

/**
 * Decodes standard base64 (as produced by {@link bytesToBase64}/btoa) back to
 * raw bytes. Return type is pinned to the ArrayBuffer-backed Uint8Array
 * overload (not the default `ArrayBufferLike`-backed one) so callers can pass
 * the result directly to APIs like `BlobPart` without a widening error.
 */
export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Encodes a UTF-8 string to base64. Ported from the oai tunnel's local helpers (tc-translate). */
export function utf8ToBase64(text: string): string {
  return bytesToBase64(new TextEncoder().encode(text));
}

/** Decodes a base64 string produced by {@link utf8ToBase64} back to UTF-8 text. */
export function base64ToUtf8(base64: string): string {
  return new TextDecoder().decode(base64ToBytes(base64));
}

export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return bytesToBase64(bytes);
}

export function base64ToBlob(base64: string, mime: string): Blob {
  return new Blob([base64ToBytes(base64)], { type: mime });
}

export function chunkBase64(base64: string, size = VOICE_CHUNK_SIZE): string[] {
  if (base64.length === 0) return [""];
  const chunks: string[] = [];
  for (let i = 0; i < base64.length; i += size) chunks.push(base64.slice(i, i + size));
  return chunks;
}

/** Encode large buffers without a per-byte string rope or argument-list spread.
 * Each block is a multiple of three bytes, so only the last block is padded.
 */
export function bytesToBase64Large(bytes: Uint8Array): string {
  const block = 9 * 1024;
  const encoded = new Uint8Array(Math.ceil(bytes.length / 3) * 4);
  const encoder = new TextEncoder();
  let written = 0;
  for (let at = 0; at < bytes.length; at += block) {
    const part = bytesToBase64(bytes.subarray(at, at + block));
    written += encoder.encodeInto(part, encoded.subarray(written)).written;
  }
  return new TextDecoder().decode(encoded);
}

/** Rust base64 STANDARD-compatible decoding: require padding and zero unused
 * bits; unlike atob, do not accept whitespace or unpadded input.
 */
export function base64ToBytesStrict(base64: string): Uint8Array<ArrayBuffer> {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const end = base64.length - padding;
  if (base64.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(base64.slice(0, end)) ||
      (padding === 2 && (B64_ALPHABET.indexOf(base64[end - 1]) & 15) !== 0) ||
      (padding === 1 && (B64_ALPHABET.indexOf(base64[end - 1]) & 3) !== 0)) {
    throw new Error("Invalid standard base64");
  }
  const bytes = new Uint8Array(base64.length / 4 * 3 - padding);
  const block = 12 * 1024;
  let at = 0;
  for (let i = 0; i < base64.length; i += block) {
    const part = base64ToBytes(base64.slice(i, i + block));
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}
