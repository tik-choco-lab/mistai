import { isOaiMultipart, type OaiEndpointPolicy, type OaiService } from "./oai-endpoints.js";

/** Decoded provider_hello. Undefined models means unadvertised, not an empty list. */
export interface OaiRoutingPeer {
  nodeId: string;
  services?: readonly string[];
  models?: readonly string[];
  modelInfo?: Readonly<Record<string, { kind?: string; metered?: boolean }>>;
}

export interface OaiRoutingOptions {
  model?: string;
  /** Only accept an explicitly advertised model; no unknown-catalog fallback. */
  strictModel?: boolean;
  providerId?: string;
  contentType?: string;
  /** Opt into the old buffered /chat/completions tunnel for oai-only peers.
   * Never set this for negotiated streaming. Typed chat fallback is separate. */
  allowLegacyChat?: boolean;
  /** Randomize candidates within each equally ranked group, not between groups. */
  random?: () => number;
}

export type OaiRoutingError = "MODEL_NOT_FOUND" | "UNSUPPORTED_SERVICE" | "PROVIDER_NOT_FOUND"
  | "MISSING_REQUIRED_PARAMETER" | "REQUEST_REJECTED";
export type OaiRoutingMode = "json" | "multipart" | "legacy-multipart-json" | "legacy-chat";
export interface OaiRoutingCandidate<P extends OaiRoutingPeer = OaiRoutingPeer> {
  peer: P;
  mode: OaiRoutingMode;
}
export type OaiRoutingResult<P extends OaiRoutingPeer = OaiRoutingPeer> =
  | { ok: true; candidates: OaiRoutingCandidate<P>[]; legacyMultipartFallback: boolean }
  | { ok: false; code: OaiRoutingError; legacyMultipartFallback: boolean };

export function advertisesOaiService(peer: OaiRoutingPeer, service: OaiService): boolean {
  // protocol.rs:360-368. Omitted services default to chat only, not oai.
  return peer.services?.includes(service) ?? false;
}

function shuffle<T>(input: readonly T[], random: () => number): T[] {
  const result = [...input];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.min(i, Math.max(0, Math.floor(random() * (i + 1))));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/** Snapshot-only selection (consumer.rs:427-446, 513-703; relay.rs:679-740).
 * Job follow-ups must be looked up in the pin store instead of being rediscovered. */
export function routeOaiProviders<P extends OaiRoutingPeer>(
  peers: readonly P[], policy: OaiEndpointPolicy, options: OaiRoutingOptions = {},
): OaiRoutingResult<P> {
  const multipart = isOaiMultipart(options.contentType ?? (policy.bodyKind === "multipart" ? "multipart/form-data" : "application/json"));
  const fallback = multipart && policy.legacyMultipartFallback;
  const error = (code: OaiRoutingError): OaiRoutingResult<P> => ({ ok: false, code, legacyMultipartFallback: fallback });
  if (policy.jobOperation) return error("REQUEST_REJECTED");
  if (multipart && policy.bodyKind !== "multipart" && policy.bodyKind !== "json-or-multipart"
    || !multipart && policy.bodyKind === "multipart") return error("REQUEST_REJECTED");

  const strict = policy.family === "responses" || policy.family === "completions";
  const model = policy.catalogModel ?? (options.model?.trim() ? options.model : undefined);
  if (policy.requiresModel && (!model || strict && model === "network-auto") ||
      options.strictModel && model === "network-auto") return error("MISSING_REQUIRED_PARAMETER");
  const requested = !policy.requiresModel && model === "network-auto" ? undefined : model;
  const scope = options.providerId === undefined ? peers : peers.filter(p => p.nodeId === options.providerId);
  if (scope.length === 0) return error("PROVIDER_NOT_FOUND");

  const eligible: OaiRoutingCandidate<P>[] = [];
  const legacy: OaiRoutingCandidate<P>[] = [];
  for (const peer of scope) {
    if (multipart) {
      if (advertisesOaiService(peer, "oai_multipart")) eligible.push({ peer, mode: "multipart" });
      else if (fallback && advertisesOaiService(peer, "oai")) legacy.push({ peer, mode: "legacy-multipart-json" });
    } else if (advertisesOaiService(peer, policy.requiredService)) {
      eligible.push({ peer, mode: "json" });
    } else if (policy.family === "chat" && options.allowLegacyChat
      && options.contentType !== "application/json; mistl-stream=1" && advertisesOaiService(peer, "oai")) {
      legacy.push({ peer, mode: "legacy-chat" });
    }
  }
  if (eligible.length + legacy.length === 0) return error("UNSUPPORTED_SERVICE");
  const random = options.random ?? Math.random;
  const success = (modern: OaiRoutingCandidate<P>[], old: OaiRoutingCandidate<P>[]): OaiRoutingResult<P> => ({
    ok: true, candidates: [...shuffle(modern, random), ...shuffle(old, random)], legacyMultipartFallback: fallback,
  });
  if (!requested) return success(eligible, legacy);

  const matches = (c: OaiRoutingCandidate<P>) => c.peer.models?.includes(requested) ?? false;
  const modernMatches = eligible.filter(matches);
  const oldMatches = legacy.filter(matches);
  if (modernMatches.length + oldMatches.length > 0) return success(modernMatches, oldMatches);
  if (options.strictModel) return error("MODEL_NOT_FOUND");
  // Explicit [] is a known list, so an unknown peer may not override a known
  // catalog's negative result. Responses/Completions never use unknown lists.
  if ([...eligible, ...legacy].some(c => c.peer.models !== undefined)) return error("MODEL_NOT_FOUND");
  if (strict) return error("UNSUPPORTED_SERVICE");
  return success(eligible, legacy);
}
