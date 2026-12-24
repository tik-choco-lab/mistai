// Noise_XX_25519_ChaChaPoly_SHA256 without a pre-shared key and with empty
// payloads (Noise Protocol Framework, revision 34), as used by peer sessions.
// The primitives come from @noble/*; WebCrypto has no ChaCha20-Poly1305 and
// X25519 only in recent browsers.
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";

export type NoiseRole = "initiator" | "responder";

const PROTOCOL = new TextEncoder().encode("Noise_XX_25519_ChaChaPoly_SHA256"); // Exactly 32 bytes.
const EMPTY = new Uint8Array(0);
const KEY_LENGTH = 32;
const TAG_LENGTH = 16;
const PATTERNS = [["e"], ["e", "ee", "s", "es"], ["s", "se"]] as const;
/** Sizes of the three messages with an empty payload. */
const MESSAGE_LENGTHS = [32, 96, 64] as const;
/** Noise reserves this nonce. */
export const RESERVED_NONCE = (1n << 64n) - 1n;

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function hkdf(chainingKey: Uint8Array, input: Uint8Array): [Uint8Array, Uint8Array] {
  const prk = hmac(sha256, chainingKey, input);
  const first = hmac(sha256, prk, Uint8Array.of(1));
  return [first, hmac(sha256, prk, concatBytes(first, Uint8Array.of(2)))];
}

/** One direction of the transport. The caller owns the nonces. */
export class NoiseCipher {
  constructor(private readonly key: Uint8Array) {}

  private cipher(nonce: bigint, ad: Uint8Array) {
    if (nonce < 0n || nonce >= RESERVED_NONCE) throw new Error("Noise nonce exhausted");
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setBigUint64(4, nonce, true);
    return chacha20poly1305(this.key, iv, ad);
  }

  encrypt(nonce: bigint, plaintext: Uint8Array, ad: Uint8Array = EMPTY): Uint8Array {
    return this.cipher(nonce, ad).encrypt(plaintext);
  }

  /** Throws unless `ciphertext` is authentic. */
  decrypt(nonce: bigint, ciphertext: Uint8Array, ad: Uint8Array = EMPTY): Uint8Array {
    if (ciphertext.length < TAG_LENGTH) throw new Error("truncated ciphertext");
    return this.cipher(nonce, ad).decrypt(ciphertext);
  }
}

export interface NoiseTransport {
  send: NoiseCipher;
  receive: NoiseCipher;
  /** Handshake hash, the value both sides sign with their DID key. */
  hash: Uint8Array;
}

/** Steps alternate, the initiator writes first. Any error ends the handshake. */
export class NoiseXX {
  private hash: Uint8Array = PROTOCOL;
  private chainingKey: Uint8Array = PROTOCOL;
  private cipher: NoiseCipher | undefined;
  private nonce = 0n;
  private remoteEphemeral: Uint8Array = EMPTY;
  private remoteStatic: Uint8Array = EMPTY;
  private step = 0;
  private dead = false;

  constructor(private readonly role: NoiseRole, prologue: Uint8Array,
    private readonly staticKey: Uint8Array, private readonly ephemeralKey: Uint8Array) {
    this.mixHash(prologue);
  }

  write(): Uint8Array {
    return this.advance(undefined);
  }

  read(message: Uint8Array): void {
    this.advance(message);
  }

  /** Splits into transport keys. Consumes the handshake. */
  finish(): NoiseTransport {
    if (this.dead || this.step !== PATTERNS.length) throw new Error("Noise handshake is not finished");
    this.dead = true;
    const [first, second] = hkdf(this.chainingKey, EMPTY).map(key => new NoiseCipher(key));
    return this.role === "initiator"
      ? { send: first, receive: second, hash: this.hash }
      : { send: second, receive: first, hash: this.hash };
  }

  private advance(incoming: Uint8Array | undefined): Uint8Array {
    const ours = (this.role === "initiator") === (this.step % 2 === 0);
    if (this.dead || this.step >= PATTERNS.length || ours !== (incoming === undefined)) {
      throw new Error("Noise handshake called out of turn");
    }
    // Cleared again only when the whole step succeeds.
    this.dead = true;
    if (incoming && incoming.length < MESSAGE_LENGTHS[this.step]) throw new Error("truncated handshake message");
    const out: Uint8Array[] = [];
    let offset = 0;
    const take = (length: number) => incoming!.slice(offset, offset += length);
    for (const token of PATTERNS[this.step]) {
      if (token === "e") {
        const key = incoming ? take(KEY_LENGTH) : x25519.getPublicKey(this.ephemeralKey);
        if (incoming) this.remoteEphemeral = key; else out.push(key);
        this.mixHash(key);
      } else if (token === "s") {
        if (incoming) this.remoteStatic = this.decryptAndHash(take(KEY_LENGTH + TAG_LENGTH));
        else out.push(this.encryptAndHash(x25519.getPublicKey(this.staticKey)));
      } else if (token === "ee") {
        this.mixKey(this.ephemeralKey, this.remoteEphemeral);
      } else if ((token === "es") === (this.role === "initiator")) {
        this.mixKey(this.ephemeralKey, this.remoteStatic);
      } else {
        this.mixKey(this.staticKey, this.remoteEphemeral);
      }
    }
    // Payloads are sent empty; a received one is authenticated and ignored.
    if (incoming) this.decryptAndHash(incoming.slice(offset)); else out.push(this.encryptAndHash(EMPTY));
    this.step += 1;
    this.dead = false;
    return concatBytes(...out);
  }

  private mixHash(data: Uint8Array): void {
    this.hash = sha256(concatBytes(this.hash, data));
  }

  /** getSharedSecret throws for low-order points, whose result is all zero. */
  private mixKey(secret: Uint8Array, remote: Uint8Array): void {
    const [chainingKey, key] = hkdf(this.chainingKey, x25519.getSharedSecret(secret, remote));
    this.chainingKey = chainingKey;
    this.cipher = new NoiseCipher(key);
    this.nonce = 0n;
  }

  private encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipher?.encrypt(this.nonce++, plaintext, this.hash) ?? plaintext;
    this.mixHash(ciphertext);
    return ciphertext;
  }

  private decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cipher?.decrypt(this.nonce++, ciphertext, this.hash) ?? ciphertext;
    this.mixHash(ciphertext);
    return plaintext;
  }
}
