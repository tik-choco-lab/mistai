// Public entry point for @tik-choco/mistai/identity — DID delegation chains
// (root -> leaf) for identifying the same person across origins/devices. See
// protocol/docs/data-contracts/docs/did-delegation.md for the full spec.
// Kept out of the package's root index.ts on purpose (like llm-config.ts):
// it exports id.ts-shaped helpers (stableStringify, various parse* helpers)
// whose names would otherwise collide or be confusing next to ./id.ts's own
// randomId/getPersistentNodeId.
export * from "./stableStringify.js";
export * from "./didKey.js";
export * from "./delegation.js";
export * from "./store.js";
export * from "./wire.js";
export * from "./pairing.js";
// mistl peer auth / capabilities (mistl-did-hello-v1, mistl-cap-v1)
export {
  nodeIdForDid,
  nodeIdMatchesDid,
  mistlCanonicalJson,
  mistlSigningPayload,
  signMistlMessage,
  verifyMistlMessage,
  isMistlDid,
  type PeerIdentitySigner,
  type MistlSigningIdentity,
} from "./mistl-sign.js";
export * from "./peer-auth.js";
export * from "./capability.js";
// Grant v1 (mist-grant), the successor of DelegationV1 and mistl-cap-v1
export * from "./grant.js";
