// Client for the System One decision API (`POST {baseUrl}/systemone`, e.g.
// Ollama's http://localhost:11434/v1/systemone). A decision model answers
// typed questions about a shared `state` with probabilities instead of
// generated text. One JSON request, one JSON response; no streaming.
//
// HTTP targets are called directly. Room targets (`mist-network://<room>`)
// go through the oai tunnel, so a provider can share a decision model in a
// room the same way it shares a chat model.

import { MistaiError } from "./errors.js";
import { providerKind, roomIdFromBaseUrl } from "./llm-config.js";
import type { FetchFn } from "./openai.js";
import { getRoomConsumers, type RoomConsumers } from "./rooms.js";

export const DECISION_PATH = "/systemone";

/** Pick one option. `criteria` maps option keys to descriptions (or null). */
export interface ChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string | null>;
}
/** Yes/no. Optional `criteria` describes what false and true mean. */
export interface NoulQuestion {
  type: "noul";
  instructions: string;
  criteria?: { false: string; true: string };
}
/** Rubric. `criteria` lists 2-10 level descriptions, lowest first. */
export interface ScoreQuestion {
  type: "score";
  instructions: string;
  criteria: string[];
}
export type DecisionQuestion = ChoiceQuestion | NoulQuestion | ScoreQuestion;

export interface DecisionRequest {
  /** Overrides the target's model when set. */
  model?: string;
  /** Text or JSON value being judged. Objects/arrays are sent as JSON. */
  state: string | Record<string, unknown> | unknown[];
  /** 1-64 named questions; answers are keyed by the same names. */
  questions: Record<string, DecisionQuestion>;
  /** Raw base64 PNG/JPEG/WebP (no data: URL), shared by every question. */
  images?: string[];
  /** Ollama `keep_alive`: duration string or seconds. */
  keepAlive?: string | number;
}

export interface ChoiceAnswer {
  type: "choice";
  /** The most likely option key. */
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}
export interface NoulAnswer {
  type: "noul";
  /** Probability of true, 0..1 (not a boolean). */
  noul: number;
  confidence?: number;
}
export interface ScoreAnswer {
  type: "score";
  /** Probability-weighted level, 0..criteria.length-1. */
  score: number;
  /** Level index (as string) -> description. */
  legend: Record<string, string>;
  /** Level index (as string) -> probability. */
  probabilities: Record<string, number>;
  confidence: number;
}
export type DecisionAnswer = ChoiceAnswer | NoulAnswer | ScoreAnswer;

export interface DecisionResponse {
  model: string;
  answers: Record<string, DecisionAnswer>;
  usage?: { input_tokens: number; output_tokens: number };
}

export interface DecisionTarget {
  baseUrl: string;
  apiKey?: string;
  model?: string;
}

export interface DecisionOptions {
  fetchFn?: FetchFn;
  signal?: AbortSignal;
  /** Room consumers for `mist-network://` targets; defaults to the registered scope. */
  rooms?: RoomConsumers;
}

/** Wire body for a request. Exposed for apps that send it themselves. */
export function decisionRequestBody(target: Pick<DecisionTarget, "model">, request: DecisionRequest): Record<string, unknown> {
  const model = request.model ?? target.model;
  if (!model) throw new MistaiError("ENDPOINT_NOT_CONFIGURED", "Decision request has no model");
  return {
    model,
    state: request.state,
    questions: request.questions,
    ...(request.images?.length ? { images: request.images } : {}),
    ...(request.keepAlive !== undefined ? { keep_alive: request.keepAlive } : {}),
  };
}

/**
 * Asks a decision model the request's questions. Works with an HTTP target
 * (`{ baseUrl: 'http://localhost:11434/v1', model: 'nimble' }`) or a resolved
 * room target. Throws MistaiError with UPSTREAM_HTTP_ERROR (details.status,
 * server `error` text in the message) or UPSTREAM_BAD_RESPONSE.
 */
export async function requestDecision(
  target: DecisionTarget,
  request: DecisionRequest,
  options: DecisionOptions = {},
): Promise<DecisionResponse> {
  const body = JSON.stringify(decisionRequestBody(target, request));
  if (providerKind(target) === "room") {
    const room = roomIdFromBaseUrl(target.baseUrl);
    if (!room) throw new MistaiError("NO_ROOM_ID", "Room target has no room id");
    const rooms = options.rooms ?? getRoomConsumers();
    const res = await rooms.requestRoomOpenAi(room, {
      path: DECISION_PATH, method: "POST", contentType: "application/json", body,
    });
    return readDecision(res.status, res.body);
  }

  const url = `${target.baseUrl.replace(/\/+$/, "")}${DECISION_PATH}`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (target.apiKey) headers.Authorization = `Bearer ${target.apiKey}`;
  let response: Response;
  try {
    response = await (options.fetchFn ?? fetch)(url, { method: "POST", headers, body, signal: options.signal });
  } catch (err) {
    throw new MistaiError("UPSTREAM_REQUEST_FAILED", `Decision API request failed: ${(err as Error).message}`);
  }
  return readDecision(response.status, await response.text().catch(() => ""));
}

function readDecision(status: number, text: string): DecisionResponse {
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { /* handled below */ }
  if (status < 200 || status >= 300) {
    const error = (json as { error?: unknown } | null)?.error;
    const message = typeof error === "string" ? error : text.slice(0, 500);
    throw new MistaiError("UPSTREAM_HTTP_ERROR", `Decision API returned an error (${status}): ${message}`, { status });
  }
  return parseDecisionResponse(json);
}

/** Validates a decision response body. Unknown answer types pass through untouched. */
export function parseDecisionResponse(json: unknown): DecisionResponse {
  const bad = (why: string) => new MistaiError("UPSTREAM_BAD_RESPONSE", `Decision API returned an unexpected response: ${why}`);
  if (!json || typeof json !== "object") throw bad("not an object");
  const { model, answers, usage } = json as Record<string, unknown>;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) throw bad("missing answers");
  for (const [name, answer] of Object.entries(answers as Record<string, unknown>)) {
    const a = answer as Record<string, unknown> | null;
    if (!a || typeof a.type !== "string") throw bad(`answer "${name}" has no type`);
    if (a.type === "choice" && typeof a.choice !== "string") throw bad(`answer "${name}" has no choice`);
    if (a.type === "noul" && typeof a.noul !== "number") throw bad(`answer "${name}" has no noul probability`);
    if (a.type === "score" && typeof a.score !== "number") throw bad(`answer "${name}" has no score`);
  }
  return {
    model: typeof model === "string" ? model : "",
    answers: answers as Record<string, DecisionAnswer>,
    ...(usage && typeof usage === "object" ? { usage: usage as DecisionResponse["usage"] } : {}),
  };
}
