import type {
  Capabilities, CreateTokenInput, CreateTokenResult, DeleteGrantResult, Grant,
  GrantInput, IssueCapabilityInput, IssueCapabilityResult, RevokeCapabilityResult,
  Service, ServiceInfo, TokenInfo, UpdateTokenInput, Usage, UsageEventsPage,
  UsageEventsQuery,
} from "./types.js";

const MAX_BODY_BYTES = 64 * 1024;
// Same bound as authz::expiry (10 * 366 days).
const MAX_TTL_SECS = 10 * 366 * 24 * 60 * 60;
/** 24 hours for `tunnel`, which the server checks. */
const MAX_CAP_TTL_SECS = 14 * 24 * 60 * 60;

export interface ServiceApiClientOptions {
  baseUrl: string;
  /** Usage/manage bearer credential. Keep manage tokens on the server. */
  token: string;
  fetch?: typeof fetch;
}

export class ServiceApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ServiceApiError";
  }
}

function normalizeBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError("baseUrl must use HTTP or HTTPS");
  }
  if (url.username || url.password) throw new TypeError("baseUrl must not contain credentials");
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (!url.pathname.endsWith("/service/v1")) {
    url.pathname = url.pathname.replace(/\/+$/, "") + "/service/v1";
  }
  return url.href;
}

function segment(value: string): string {
  // URL parsers normalize dot segments even when percent encoded.
  if (!value || value === "." || value === "..") throw new TypeError("invalid path segment");
  return encodeURIComponent(value).replace(/[!'()*]/g, char =>
    "%" + char.charCodeAt(0).toString(16).toUpperCase());
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function checkNumber(value: unknown): void {
  if (typeof value === "number" && (!Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
    throw new RangeError("Service API numbers must be finite and integers must be safe");
  }
}

function checkResponseNumbers(value: unknown): void {
  checkNumber(value);
  if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) checkResponseNumbers(item);
  }
}

function encodeBody(body: object, maxTtl: number): { json: string; bytes: number } {
  if (!isObject(body)) throw new TypeError("body must be a JSON object");
  const json = JSON.stringify(body, (_key, value: unknown) => {
    checkNumber(value);
    return value;
  });
  if (json === undefined) throw new TypeError("body must be a JSON object");
  const bytes = new TextEncoder().encode(json).byteLength;
  if (bytes > MAX_BODY_BYTES) throw new RangeError("JSON body exceeds 64 KiB");
  // Validate the actual serialized fields, including objects with toJSON.
  const args: unknown = JSON.parse(json);
  if (!isObject(args)) throw new TypeError("body must be a JSON object");
  if (args.expires_at !== undefined && args.ttl_secs !== undefined) {
    throw new TypeError("use either expires_at or ttl_secs");
  }
  if (args.ttl_secs !== undefined &&
      (!isUInt(args.ttl_secs) || args.ttl_secs < 60 || args.ttl_secs > maxTtl)) {
    throw new RangeError(`ttl_secs must be an integer between 60 and ${maxTtl}`);
  }
  return { json, bytes };
}

function serviceQuery(service?: Service): string {
  return service === undefined ? "" : `?service=${encodeURIComponent(service)}`;
}

function eventsQuery({ after, limit }: UsageEventsQuery): string {
  const query = new URLSearchParams();
  if (after !== undefined) {
    if (!isUInt(after)) throw new RangeError("after must be a non-negative safe integer");
    query.set("after", String(after));
  }
  if (limit !== undefined) {
    if (!isUInt(limit) || limit < 1 || limit > 1000) throw new RangeError("limit must be between 1 and 1000");
    query.set("limit", String(limit));
  }
  return query.size ? `?${query}` : "";
}

/** Server-side client for a mistl node's dashboard Service API. */
export class ServiceApiClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: ServiceApiClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.token = options.token;
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: object,
    maxTtl = MAX_TTL_SECS,
  ): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` };
    const init: RequestInit = { method, headers, credentials: "omit", redirect: "error" };
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      if (body === undefined) throw new TypeError("body must be a JSON object");
      const { json, bytes } = encodeBody(body, maxTtl);
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(bytes);
      init.body = json;
    }
    const response = await this.fetchFn(this.baseUrl + path, init);
    if (!response.ok) {
      const payload: unknown = await response.json().catch(() => undefined);
      if (isObject(payload) && isObject(payload.error) &&
          typeof payload.error.code === "string" && typeof payload.error.message === "string") {
        throw new ServiceApiError(response.status, payload.error.code, payload.error.message);
      }
      throw new ServiceApiError(response.status, "http_error", response.statusText || `HTTP ${response.status}`);
    }
    const result: unknown = await response.json();
    checkResponseNumbers(result);
    return result as T;
  }

  getInfo(): Promise<ServiceInfo> {
    return this.request("GET", "/info");
  }

  getUsage(service?: Service): Promise<Usage> {
    return this.request("GET", "/usage" + serviceQuery(service));
  }

  async getUsageEvents(query: UsageEventsQuery = {}): Promise<UsageEventsPage> {
    return this.request("GET", "/usage/events" + eventsQuery(query));
  }

  /**
   * Drain the feed, yielding whole pages (including the final empty page).
   * Inspect gap/oldest before processing, and persist next only after processing
   * each page. No cursor state is stored by the client.
   */
  async *iterateUsageEvents({ after = 0, limit }: UsageEventsQuery = {}): AsyncIterable<UsageEventsPage> {
    for (;;) {
      const page = await this.getUsageEvents({ after, limit });
      if (!Array.isArray(page.events) || !isUInt(page.next) ||
          (page.oldest !== null && !isUInt(page.oldest)) || typeof page.gap !== "boolean" ||
          (page.events.length === 0 ? page.next !== after : page.next <= after)) {
        throw new Error("Invalid usage events page/cursor");
      }
      // Capture the next cursor before yielding the mutable JSON response.
      const next = page.next;
      const done = page.events.length === 0;
      yield page;
      if (done) return;
      after = next;
    }
  }

  listGrants(service?: Service): Promise<Grant[]> {
    return this.request("GET", "/grants" + serviceQuery(service));
  }

  async putGrant(service: Service, subject: string, body: GrantInput): Promise<Grant> {
    return this.request("PUT", `/grants/${segment(service)}/${segment(subject)}`, body);
  }

  async deleteGrant(service: Service, subject: string): Promise<DeleteGrantResult> {
    return this.request("DELETE", `/grants/${segment(service)}/${segment(subject)}`);
  }

  listTokens(): Promise<TokenInfo[]> {
    return this.request("GET", "/tokens");
  }

  createToken(body: CreateTokenInput): Promise<CreateTokenResult> {
    return this.request("POST", "/tokens", body);
  }

  async updateToken(id: string, patch: UpdateTokenInput): Promise<TokenInfo> {
    return this.request("PATCH", `/tokens/${segment(id)}`, patch);
  }

  /** Revoke the infer-only token; the server retains its metadata. */
  async deleteToken(id: string): Promise<TokenInfo> {
    return this.request("DELETE", `/tokens/${segment(id)}`);
  }

  listCapabilities(): Promise<Capabilities> {
    return this.request("GET", "/caps");
  }

  issueCapability(body: IssueCapabilityInput): Promise<IssueCapabilityResult> {
    return this.request("POST", "/caps", body, MAX_CAP_TTL_SECS);
  }

  async revokeCapability(id: string): Promise<RevokeCapabilityResult> {
    return this.request("DELETE", `/caps/${segment(id)}`);
  }
}
