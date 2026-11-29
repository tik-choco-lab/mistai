// Stable error codes for local failures and recognized P2P remote errors.
// Unknown or missing wire codes retain REMOTE_ERROR and the original message.

export type MistaiErrorCode =
  | "NO_ROOM_ID"
  | "JOIN_FAILED"
  | "PROVIDER_NOT_FOUND"
  | "TOOLS_UNSUPPORTED"
  | "PROVIDER_DISCONNECTED"
  | "REQUEST_TIMEOUT"
  | "TTS_TEXT_TOO_LONG"
  | "TTS_TIMEOUT"
  | "STT_TIMEOUT"
  | "TTS_OUT_OF_ORDER"
  | "TTS_AUDIO_TOO_LARGE"
  | "TTS_DECODE_FAILED"
  | "REMOTE_ERROR"
  | "UNSUPPORTED_SERVICE"
  | "MODEL_NOT_SHARED"
  | "FORBIDDEN"
  | "USAGE_LIMIT_EXCEEDED"
  | "UNSUPPORTED_PATH"
  | "REQUEST_REJECTED"
  | "REQUEST_TOO_LARGE"
  | "UPSTREAM_REQUEST_FAILED"
  | "UPSTREAM_HTTP_ERROR"
  | "UPSTREAM_BAD_RESPONSE"
  | "MODEL_LIST_EMPTY"
  | "ENDPOINT_NOT_CONFIGURED"
  | "INVALID_PAIRING_CODE"
  | "PAIRING_TIMEOUT"
  | "PAIRING_REJECTED"
  | "PAIRING_INVALID_DELEGATION";

const REMOTE_CODES = new Map<string, MistaiErrorCode>([
  ["unsupported_service", "UNSUPPORTED_SERVICE"],
  ["model_not_shared", "MODEL_NOT_SHARED"],
  ["forbidden", "FORBIDDEN"],
  ["usage_limit_exceeded", "USAGE_LIMIT_EXCEEDED"],
  ["unsupported_path", "UNSUPPORTED_PATH"],
  ["request_rejected", "REQUEST_REJECTED"],
  ["request_too_large", "REQUEST_TOO_LARGE"],
]);

export class MistaiError extends Error {
  readonly code: MistaiErrorCode;
  /** Interpolation values for localized messages (e.g. `{ status: 401 }`). */
  readonly details?: Record<string, unknown>;
  /** Original P2P wire code, even when unrecognized. */
  readonly remoteCode?: string;

  constructor(code: MistaiErrorCode, message: string, details?: Record<string, unknown>, remoteCode?: string) {
    super(message);
    this.name = "MistaiError";
    this.code = code;
    this.details = details;
    this.remoteCode = remoteCode;
  }

  /** Convert llm_error, voice_error or oai_error (not an upstream HTTP body). */
  static fromRemote(message: string, code?: string, details?: Record<string, unknown>): MistaiError {
    return new MistaiError(
      REMOTE_CODES.get(code ?? "") ?? "REMOTE_ERROR",
      message,
      code === undefined ? details : { ...details, code },
      code,
    );
  }
}

export type RemoteErrorScope = "provider" | "request" | "authorization" | "unknown";

/**
 * Classify the error without deciding whether the request may be retried.
 * mistl develop: ai/protocol.rs:341-358, ai/oai_tunnel.rs:453-480,
 * authz/mod.rs:250-305. Its consumer.rs:917-925 reports errors without
 * automatic failover; even a provider-scoped error is not a retry guarantee.
 */
export function remoteErrorScope(err: unknown): RemoteErrorScope {
  if (!(err instanceof MistaiError)) return "unknown";
  // Recognize the legacy REMOTE_ERROR + details.code representation too.
  const code = err.code === "REMOTE_ERROR" && typeof err.details?.code === "string"
    ? REMOTE_CODES.get(err.remoteCode ?? err.details.code)
    : err.code;
  switch (code) {
    case "UNSUPPORTED_SERVICE":
    case "MODEL_NOT_SHARED":
      return "provider";
    case "UNSUPPORTED_PATH":
    case "REQUEST_REJECTED":
    case "REQUEST_TOO_LARGE":
      return "request";
    case "FORBIDDEN":
    case "USAGE_LIMIT_EXCEEDED":
      return "authorization";
    default:
      return "unknown";
  }
}

export function isAuthorizationError(err: unknown): boolean {
  return remoteErrorScope(err) === "authorization";
}
