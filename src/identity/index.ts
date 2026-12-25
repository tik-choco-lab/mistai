// Public entry point for @tik-choco/mistai/identity: DID keys, the mistl DID
// hello and grants. Pairing, stored grants and state records are in
// @tik-choco/mistseed/auth.
// Kept out of the package's root index.ts on purpose (like llm-config.ts):
// it exports id.ts-shaped helpers whose names would otherwise be confusing next
// to ./id.ts's own randomId/getPersistentNodeId.
export * from "./stableStringify.js";
export * from "./didKey.js";
export * from "./wire.js";
// mistl peer auth (mistl-did-hello-v1)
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
// Grant v1 (mist-grant)
export * from "./grant.js";
export { decodeGrantMessage, encodeGrantMessage, type PresentedGrant } from "./grant-exchange.js";
