// The one place where chat completion parameters are adapted to an upstream,
// right before the HTTP request. Wire v1 and the consumer/provider services
// keep carrying the caller's effort string unchanged.
//
// Differences handled here (details and caveats in docs/provider-compat.md):
// - openai: the accepted reasoning_effort set depends on the model; models
//   without reasoning reject the field; reasoning models want
//   max_completion_tokens and may reject a non-default temperature.
// - ollama (/v1): reasoning_effort is none/low/medium/high; the native `think`
//   field is not the /v1 control; max_tokens is the output limit.
// - generic: unknown API, so the request is passed through as the caller built
//   it. Only an explicit 400 from the upstream changes it.
// `tools` / `tool_choice` are never removed: that would silently change what the
// caller asked for. mistai itself never adds temperature.

import effortTable from "./reasoning-efforts.json" with { type: "json" };

export type ChatProviderKind = "openai" | "ollama" | "generic";

export interface ChatCompatContext {
  baseUrl: string;
  model?: string;
  /** Overrides the kind guessed from baseUrl (e.g. Ollama on a non-default port). */
  providerKind?: ChatProviderKind;
}

type Body = Record<string, unknown>;

// The accepted values per provider and model family live in
// reasoning-efforts.json, which mistl reads too. [] = the model has no reasoning.
interface ProviderEfforts {
  unlisted: { efforts?: readonly string[] | null; alias?: Record<string, string> };
  models: Record<string, readonly string[]>;
}
const TABLE = effortTable as unknown as {
  ladder: readonly string[];
  match: { stripPrefix: string; suffixSeparators: string };
  providers: { openai: ProviderEfforts; ollama: ProviderEfforts };
};
const LADDER = TABLE.ladder;
const OPENAI = TABLE.providers.openai;
const OLLAMA = TABLE.providers.ollama;

/** A family matches itself and its suffixed variants, never a sibling version
 * ("gpt-5" covers "gpt-5-mini" but not "gpt-5.1"). The longest family wins. */
function lookup(models: ProviderEfforts["models"], model: string): readonly string[] | undefined {
  const { stripPrefix, suffixSeparators } = TABLE.match;
  const name = model.startsWith(stripPrefix) ? model.slice(stripPrefix.length) : model;
  let best: string | undefined;
  for (const family of Object.keys(models)) {
    if (name !== family && !(name.startsWith(family) && suffixSeparators.includes(name[family.length]))) continue;
    if (best === undefined || family.length > best.length) best = family;
  }
  return best === undefined ? undefined : models[best];
}

export function detectProviderKind(baseUrl: string): ChatProviderKind {
  let url: URL;
  try { url = new URL(baseUrl.trim()); } catch { return "generic"; }
  if (url.hostname === "api.openai.com" || url.hostname.endsWith(".api.openai.com")) return "openai";
  if (url.port === "11434" || url.hostname === "ollama.com") return "ollama";
  return "generic";
}

/** What an upstream told us in a 400, kept in memory per (baseUrl, model). */
interface Learned {
  efforts?: readonly string[];
  removed: Set<string>;
  renamed: Map<string, string>;
}
const learnedByTarget = new Map<string, Learned>();
const targetKey = (context: ChatCompatContext, body: Body) =>
  JSON.stringify([context.baseUrl.trim().replace(/\/+$/, ""), context.model ?? body.model ?? ""]);

export function resetChatCompatCache(): void {
  learnedByTarget.clear();
}

/** The supported value closest to the requested one, preferring the higher on a
 * tie. So "none" becomes the lowest supported value and "max" the highest.
 * Undefined (send nothing) for unrecognized values or an empty set. */
function nearestEffort(requested: string, supported: readonly string[]): string | undefined {
  if (supported.includes(requested)) return requested;
  const rank = LADDER.indexOf(requested);
  if (rank < 0) return undefined;
  let best: string | undefined;
  for (const value of LADDER) {
    if (!supported.includes(value)) continue;
    if (best === undefined || Math.abs(LADDER.indexOf(value) - rank) <= Math.abs(LADDER.indexOf(best) - rank)) best = value;
  }
  return best;
}

function rename(body: Body, from: string, to: string): void {
  if (!Object.hasOwn(body, from)) return;
  if (!Object.hasOwn(body, to)) body[to] = body[from];
  delete body[from];
}

function setEffort(body: Body, supported: readonly string[]): void {
  if (typeof body.reasoning_effort !== "string") return;
  const effort = nearestEffort(body.reasoning_effort, supported);
  if (effort === undefined) delete body.reasoning_effort;
  else body.reasoning_effort = effort;
}

type Adapter = (body: Body, model: string, learned: Learned | undefined) => void;
const adapters: Record<ChatProviderKind, Adapter> = {
  openai(body, model, learned) {
    delete body.think;
    const known = lookup(OPENAI.models, model);
    const supported = learned?.efforts ?? known ?? OPENAI.unlisted.efforts;
    if (supported) setEffort(body, supported);
    // Unlisted model: let the upstream decide, except for values OpenAI never
    // accepts (the table's alias, "max" becomes "xhigh").
    else if (typeof body.reasoning_effort === "string" && Object.hasOwn(OPENAI.unlisted.alias ?? {}, body.reasoning_effort)) {
      body.reasoning_effort = OPENAI.unlisted.alias![body.reasoning_effort];
    }
    if (known?.length) rename(body, "max_tokens", "max_completion_tokens");
  },
  ollama(body, model, learned) {
    const think = body.think;
    delete body.think;
    if (body.reasoning_effort === undefined) {
      if (typeof think === "boolean") body.reasoning_effort = think ? "medium" : "none";
      else if (typeof think === "string") body.reasoning_effort = think;
    }
    setEffort(body, learned?.efforts ?? lookup(OLLAMA.models, model) ?? OLLAMA.unlisted.efforts ?? []);
    // reasoning_effort is what /v1 reads; `think: false` states the same intent
    // for servers that look at the native field (others ignore it).
    if (body.reasoning_effort === "none") body.think = false;
    rename(body, "max_completion_tokens", "max_tokens");
  },
  generic(body, _model, learned) {
    if (learned?.efforts) setEffort(body, learned.efforts);
  },
};

/** Returns a copy of a chat completions body adapted to the target. Only
 * top-level members change; untouched members keep their order. */
export function adaptChatRequest(body: Body, context: ChatCompatContext): Body {
  return adaptWith(body, context, learnedByTarget.get(targetKey(context, body)));
}

function adaptWith(body: Body, context: ChatCompatContext, learned: Learned | undefined): Body {
  const result = { ...body };
  const kind = context.providerKind && Object.hasOwn(adapters, context.providerKind)
    ? context.providerKind : detectProviderKind(context.baseUrl);
  const model = context.model ?? (typeof body.model === "string" ? body.model : "");
  adapters[kind](result, model, learned);
  if (learned) {
    for (const [from, to] of learned.renamed) rename(result, from, to);
    for (const key of learned.removed) delete result[key];
  }
  return result;
}

/** Optional tuning fields that may be dropped when an upstream rejects them. */
const DROPPABLE = new Set([
  "reasoning_effort", "reasoning", "think", "temperature", "top_p", "presence_penalty",
  "frequency_penalty", "logprobs", "top_logprobs", "logit_bias", "parallel_tool_calls",
  "stream_options", "verbosity",
]);
/** An output limit is moved to its other name, never dropped. */
const LIMIT_NAMES: Record<string, string> = { max_tokens: "max_completion_tokens", max_completion_tokens: "max_tokens" };

const quoted = (text: string) => [...text.matchAll(/['"]([a-z]+)['"]/g)].map(match => match[1]);

/** Reads what a 400 body says about the sent request and returns it merged
 * into a copy of what is already known. Nothing is recorded here: the caller
 * keeps the result only after the adapted request has succeeded. Undefined =
 * not a parameter rejection we understand. */
function learn(errorText: string, sent: Body, known: Learned | undefined): Learned | undefined {
  let message = errorText, param: unknown, code: unknown;
  try {
    const json = JSON.parse(errorText) as { error?: unknown; message?: unknown } | null;
    const error = (typeof json?.error === "object" && json.error !== null ? json.error : json) as
      { message?: unknown; param?: unknown; code?: unknown } | null;
    if (typeof json?.error === "string") message = json.error;
    else if (typeof error?.message === "string") message = error.message;
    param = error?.param;
    code = error?.code;
  } catch { /* Plain-text error body. */ }

  const learned: Learned = { efforts: known?.efforts, removed: new Set(known?.removed), renamed: new Map(known?.renamed) };
  const reject = (name: string): boolean => {
    if (!Object.hasOwn(sent, name)) return false;
    if (Object.hasOwn(LIMIT_NAMES, name)) {
      learned.renamed.delete(LIMIT_NAMES[name]);
      learned.renamed.set(name, LIMIT_NAMES[name]);
    } else if (DROPPABLE.has(name)) learned.removed.add(name);
    else return false;
    return true;
  };

  // Ollama: the model cannot think at all.
  if (/does not support thinking/i.test(message)) {
    const rejected = ["reasoning_effort", "reasoning", "think"].filter(reject);
    return rejected.length > 0 ? learned : undefined;
  }

  // OpenAI "Supported values are: ..." / Ollama "invalid reasoning value".
  const list = /Supported values are:([^.]*)/i.exec(message)?.[1]
    ?? /invalid reasoning value[^(]*\(must be ([^)]*)\)/i.exec(message)?.[1];
  const name = typeof param === "string" && param ? param
    : /(?:Unsupported (?:value|parameter)|Invalid value): ['"]([\w.]+)['"]/i.exec(message)?.[1]
      ?? (/invalid reasoning value/i.test(message) ? "reasoning_effort" : undefined);
  if (name === "reasoning_effort" && list !== undefined && Object.hasOwn(sent, name)) {
    const efforts = quoted(list).filter(value => LADDER.includes(value));
    if (!efforts.length) return undefined;
    learned.efforts = efforts;
    return learned;
  }

  const unrecognized = /Unrecognized request arguments? supplied:\s*([\w, ]+)/i.exec(message)?.[1];
  if (unrecognized) {
    const rejected = unrecognized.split(",").map(item => item.trim()).filter(reject);
    return rejected.length > 0 ? learned : undefined;
  }
  const unsupported = code === "unsupported_parameter" || code === "unsupported_value"
    || /Unsupported (?:parameter|value):/i.test(message);
  return unsupported && name !== undefined && reject(name) ? learned : undefined;
}

/**
 * Sends an adapted chat request. If the upstream rejects a parameter with a 400
 * (so nothing was generated or streamed), adapts again with what the error said
 * and resends exactly once. Any other response is returned untouched.
 *
 * What the error taught is remembered for later requests only if the resend
 * succeeds. A way that failed is never recorded.
 */
export async function sendChatWithCompat(
  body: Body,
  context: ChatCompatContext,
  send: (adapted: Body) => Promise<Response>,
): Promise<Response> {
  const key = targetKey(context, body);
  const known = learnedByTarget.get(key);
  const first = adaptWith(body, context, known);
  const response = await send(first);
  if (response.status !== 400) return response;
  const errorText = await response.clone().text().catch(() => "");
  const candidate = learn(errorText, first, known);
  if (!candidate) return response;
  const second = adaptWith(body, context, candidate);
  if (JSON.stringify(second) === JSON.stringify(first)) return response;
  void response.body?.cancel().catch(() => {});
  const retried = await send(second);
  if (retried.ok) learnedByTarget.set(key, candidate);
  return retried;
}
