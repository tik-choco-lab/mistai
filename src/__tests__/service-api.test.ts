import { describe, expect, it, vi } from "vitest";
import {
  ServiceApiClient, ServiceApiError,
  type Capabilities, type CreateTokenInput, type Grant,
  type GrantInput, type IssueCapabilityInput, type Limits,
  type ServiceInfo, type TokenInfo, type Usage, type UsageEventsPage,
} from "../service-api/index.js";

const base = "https://provider.example/service/v1";
const token = "mst_test";
const subject = "did:key:<customer>";
const grantPath = "/grants/ai/did%3Akey%3A%3Ccustomer%3E";
const tokenId = "<token-id>";
const capId = "0123456789abcdef0123456789abcdef";
const limits: Limits = { period: "day", max_requests: 100, max_output_chars: null, max_stored_bytes: null };

// Vectors from mistl develop:docs/service-api.md, plus Rust-only list shapes.
const info: ServiceInfo = {
  api: 1, did: "did:key:<provider>", node_id: "0123456789abcdef",
  services: { ai: { mode: "allowlist" }, escrow: { mode: "open" } }, require_token: true,
};
const usage: Usage = {
  ai: [{
    account: "token:<token-id>", token: tokenId, name: "customer", period: "day",
    period_start: "2026-11-27T00:00:00Z", requests: 7, output_chars: 800, limits,
  }],
  escrow: [],
};
const events: UsageEventsPage = {
  events: [{
    seq: 43, at: "2026-11-27T12:00:00.123Z", service: "ai", action: "infer",
    op: "chat", token: tokenId, model: "example-model", requests: 1, output_chars: 120,
  }],
  next: 43, oldest: 1, gap: false,
};
const grantInput: GrantInput = { ttl_secs: 86400, note: "subscription", limits: { period: "day", max_requests: 100 } };
const grant: Grant = { service: "ai", subject, expires_at: "2026-11-28T12:00:00Z", note: "subscription", limits };
const tokenInput: CreateTokenInput = {
  name: "customer", models: ["example-model"], limits: { period: "month", max_requests: 1000 }, ttl_secs: 2592000,
};
const tokenInfo: TokenInfo = {
  id: tokenId, name: "customer", hint: "mst_abcd\u2026", created_at: "2026-11-27T12:00:00Z",
  expires_at: "2026-12-27T12:00:00Z", revoked_at: null, last_used_at: null,
  models: ["example-model"], limits: { ...limits, period: "month", max_requests: 1000 }, scopes: ["infer"],
};
const capInput: IssueCapabilityInput = {
  aud: subject, service: "ai", actions: ["infer"], ttl_secs: 86400,
  limits: { period: "day", max_requests: 100 }, deliver: true,
};
const cap = {
  t: "mistl-cap-v1", id: capId, fromId: "did:key:<provider>", aud: subject,
  svc: "ai", act: ["infer"], res: "*", nbf: 1795780800000, exp: 1795867200000,
  lim: { period: "day", max_requests: 100 }, signature: "<signature>",
} as const;
const capabilities: Capabilities = {
  issued: [{ cap: { ...cap, act: ["infer"] }, revoked: false }],
  held: [{ ...cap, act: ["infer"], prf: { ...cap, act: ["infer"] } }],
  presented: [{
    node: info.node_id, did: subject,
    cap: { id: capId, fromId: cap.fromId, aud: subject, svc: "ai", act: ["infer"], res: "*", exp: cap.exp, lim: limits },
  }],
  revoked: [{ id: capId, exp: cap.exp, at: cap.nbf }],
};

function mockClient(baseUrl = base) {
  const fetchMock = vi.fn<typeof fetch>();
  return { fetchMock, client: new ServiceApiClient({ baseUrl, token, fetch: fetchMock }) };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

describe("ServiceApiClient", () => {
  it.each([
    "https://provider.example", "https://provider.example/",
    base, base + "/", base + "///", base + "?dashboard_token=ignored#fragment",
  ])("normalizes base URL %s", async baseUrl => {
    const { client, fetchMock } = mockClient(baseUrl);
    fetchMock.mockResolvedValueOnce(jsonResponse(info));
    expect(await client.getInfo()).toEqual(info);
    expect(fetchMock.mock.calls[0][0]).toBe(base + "/info");
  });

  it("maps every documented endpoint, header, body and response", async () => {
    const { client, fetchMock } = mockClient();
    const patched = { ...tokenInfo, expires_at: "2026-12-04T12:00:00Z" };
    const revoked = { ...patched, revoked_at: "2026-11-27T12:30:00Z" };
    const patch = { ttl_secs: 604800, models: ["example-model"] };
    const emptyGrant = { ...grant, expires_at: null, note: null, limits: null };
    const allUsage = { ...usage, escrow: [{ node: info.node_id, did: null, stored_bytes: 42, limit: null }] };
    const cases: {
      call: () => Promise<unknown>; method: string; path: string;
      response: unknown; body?: object; status?: number;
    }[] = [
      { call: () => client.getInfo(), method: "GET", path: "/info", response: info },
      { call: () => client.getUsage(), method: "GET", path: "/usage", response: allUsage },
      { call: () => client.getUsage("ai"), method: "GET", path: "/usage?service=ai", response: usage },
      { call: () => client.getUsage("escrow"), method: "GET", path: "/usage?service=escrow", response: { ai: [], escrow: allUsage.escrow } },
      { call: () => client.getUsageEvents(), method: "GET", path: "/usage/events", response: events },
      { call: () => client.getUsageEvents({ after: 42, limit: 100 }), method: "GET", path: "/usage/events?after=42&limit=100", response: events },
      { call: () => client.listGrants(), method: "GET", path: "/grants", response: [emptyGrant] },
      { call: () => client.listGrants("ai"), method: "GET", path: "/grants?service=ai", response: [emptyGrant] },
      { call: () => client.putGrant("ai", subject, grantInput), method: "PUT", path: grantPath, response: grant, body: grantInput },
      { call: () => client.putGrant("ai", subject, {}), method: "PUT", path: grantPath, response: emptyGrant, body: {} },
      { call: () => client.deleteGrant("ai", subject), method: "DELETE", path: grantPath, response: { removed: true } },
      { call: () => client.listTokens(), method: "GET", path: "/tokens", response: [tokenInfo] },
      { call: () => client.createToken(tokenInput), method: "POST", path: "/tokens", response: { token: "mst_<secret>", info: tokenInfo }, body: tokenInput, status: 201 },
      { call: () => client.updateToken(tokenId, patch), method: "PATCH", path: "/tokens/%3Ctoken-id%3E", response: patched, body: patch },
      { call: () => client.updateToken(tokenId, { expires_at: null }), method: "PATCH", path: "/tokens/%3Ctoken-id%3E", response: { ...patched, expires_at: null }, body: { expires_at: null } },
      { call: () => client.deleteToken(tokenId), method: "DELETE", path: "/tokens/%3Ctoken-id%3E", response: revoked },
      { call: () => client.listCapabilities(), method: "GET", path: "/caps", response: { issued: [], held: [], presented: [], revoked: [] } },
      { call: () => client.listCapabilities(), method: "GET", path: "/caps", response: capabilities },
      { call: () => client.issueCapability(capInput), method: "POST", path: "/caps", response: { cap, delivered: false }, body: capInput, status: 201 },
      { call: () => client.revokeCapability(capId), method: "DELETE", path: "/caps/" + capId, response: { revoked: true, broadcast: true } },
    ];
    for (const test of cases) {
      fetchMock.mockResolvedValueOnce(jsonResponse(test.response, test.status));
      expect(await test.call(), test.path).toEqual(test.response);
      const [url, init] = fetchMock.mock.calls.at(-1)!;
      expect(url).toBe(base + test.path);
      expect(init?.method).toBe(test.method);
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe("Bearer " + token);
      expect(init?.credentials).toBe("omit");
      expect(init?.redirect).toBe("error");
      if (test.body) {
        const body = JSON.stringify(test.body);
        expect(init?.body).toBe(body);
        expect(headers.get("content-type")).toBe("application/json");
        expect(headers.get("content-length")).toBe(String(new TextEncoder().encode(body).length));
      } else {
        expect(init?.body).toBeUndefined();
        expect(headers.has("content-type")).toBe(false);
        expect(headers.has("content-length")).toBe(false);
      }
    }
    expect(fetchMock).toHaveBeenCalledTimes(cases.length);
  });

  it("percent-encodes IDs as single path segments", async () => {
    const { client, fetchMock } = mockClient();
    fetchMock.mockResolvedValueOnce(jsonResponse({ revoked: true, broadcast: false }));
    await client.revokeCapability("id/a?b#c%!");
    expect(fetchMock.mock.calls[0][0]).toBe(base + "/caps/id%2Fa%3Fb%23c%25%21");
    await expect(client.deleteToken("..")).rejects.toThrow("path segment");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("parses documented and future server errors", async () => {
    const { client, fetchMock } = mockClient();
    const errors = [
      [403, "scope_required", "API token lacks the required scope"],
      [400, "invalid_request", "unknown body key"],
      [429, "future_code", "future message"],
    ] as const;
    for (const [status, code, message] of errors) {
      fetchMock.mockResolvedValueOnce(jsonResponse({ error: { code, message } }, status));
      const result = client.getInfo();
      await expect(result).rejects.toBeInstanceOf(ServiceApiError);
      await expect(result).rejects.toMatchObject({ name: "ServiceApiError", status, code, message });
    }
    fetchMock.mockResolvedValueOnce(new Response("proxy error", { status: 502 }));
    await expect(client.getInfo()).rejects.toMatchObject({ status: 502, code: "http_error" });
  });

  it("validates mutually exclusive expiry, TTL, query and object bodies before fetch", async () => {
    const { client, fetchMock } = mockClient();
    const invalid = { expires_at: "2026-11-28T12:00:00Z", ttl_secs: 60 };
    await expect(client.putGrant("ai", subject, invalid as unknown as GrantInput)).rejects.toThrow("either");
    await expect(client.createToken({ name: "customer", ...invalid } as unknown as CreateTokenInput)).rejects.toThrow("either");
    for (const ttl_secs of [0, 59, -1, 60.5, 10 * 366 * 86400 + 1, NaN, Infinity]) {
      await expect(client.updateToken(tokenId, { ttl_secs })).rejects.toThrow();
    }
    await expect(client.issueCapability({ ...capInput, ttl_secs: 366 * 86400 + 1 })).rejects.toThrow("ttl_secs");
    for (const limit of [0, 1001, 1.5, NaN, Infinity]) {
      await expect(client.getUsageEvents({ limit })).rejects.toThrow("limit");
    }
    for (const after of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(client.getUsageEvents({ after })).rejects.toThrow("after");
    }
    for (const body of [null, [], "text", { toJSON: () => [] }]) {
      await expect(client.putGrant("ai", subject, body as unknown as GrantInput)).rejects.toThrow("JSON object");
    }
    expect(fetchMock).not.toHaveBeenCalled();
    for (const ttl_secs of [60, 10 * 366 * 86400]) {
      fetchMock.mockResolvedValueOnce(jsonResponse(grant));
      await expect(client.putGrant("ai", subject, { ttl_secs })).resolves.toEqual(grant);
    }
    for (const limit of [1, 1000]) {
      fetchMock.mockResolvedValueOnce(jsonResponse(events));
      await expect(client.getUsageEvents({ limit })).resolves.toEqual(events);
    }
  });

  it("enforces 64 KiB of UTF-8 JSON (not UTF-16 characters)", async () => {
    const { client, fetchMock } = mockClient();
    const overhead = new TextEncoder().encode(JSON.stringify({ note: "" })).length;
    const note = "a".repeat(65536 - overhead);
    fetchMock.mockResolvedValueOnce(jsonResponse(grant));
    await client.putGrant("ai", subject, { note });
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("content-length")).toBe("65536");
    await expect(client.putGrant("ai", subject, { note: note + "a" })).rejects.toThrow("64 KiB");
    await expect(client.putGrant("ai", subject, { note: "\u3042".repeat(22000) })).rejects.toThrow("64 KiB");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fetchMock.mockResolvedValueOnce(jsonResponse(grant));
    await client.putGrant("ai", subject, { note: "\u3042" });
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get("content-length")).toBe(String(overhead + 3));
  });

  it("drains pages lazily, advances next, and reports gap and oldest unchanged", async () => {
    const { client, fetchMock } = mockClient();
    const gapPage = { ...events, oldest: 43, gap: true };
    const secondPage = { ...events, events: [{ ...events.events[0], seq: 44 }], next: 44, oldest: 43 };
    const empty = { events: [], next: 44, oldest: 43, gap: false };
    for (const page of [gapPage, secondPage, empty]) fetchMock.mockResolvedValueOnce(jsonResponse(page));
    const iterable = client.iterateUsageEvents({ after: 10, limit: 100 });
    expect(fetchMock).not.toHaveBeenCalled();
    const pages: UsageEventsPage[] = [];
    for await (const page of iterable) pages.push(page);
    expect(pages).toEqual([gapPage, secondPage, empty]);
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual([
      base + "/usage/events?after=10&limit=100",
      base + "/usage/events?after=43&limit=100",
      base + "/usage/events?after=44&limit=100",
    ]);
    fetchMock.mockResolvedValueOnce(jsonResponse({ events: [], next: 0, oldest: null, gap: false }));
    for await (const page of client.iterateUsageEvents()) expect(page.oldest).toBeNull();
    expect(fetchMock.mock.calls.at(-1)![0]).toBe(base + "/usage/events?after=0");
  });

  it("surfaces a gap even on an empty page and rejects non-advancing or unsafe cursors", async () => {
    const { client, fetchMock } = mockClient();
    const gap = { events: [], next: 42, oldest: 50, gap: true };
    fetchMock.mockResolvedValueOnce(jsonResponse(gap));
    const iterator = client.iterateUsageEvents({ after: 42 })[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ value: gap, done: false });
    expect((await iterator.next()).done).toBe(true);
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...events, next: 42 }));
    await expect(client.iterateUsageEvents({ after: 42 })[Symbol.asyncIterator]().next()).rejects.toThrow("cursor");
    fetchMock.mockResolvedValueOnce(new Response('{"events":[],"next":9007199254740993,"oldest":null,"gap":false}'));
    await expect(client.getUsageEvents()).rejects.toThrow("safe");
  });
});
