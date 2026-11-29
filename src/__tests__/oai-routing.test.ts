import { describe, expect, it } from "vitest";
import { resolveOaiEndpoint, type OaiEndpointPolicy } from "../oai-endpoints.js";
import { routeOaiProviders, type OaiRoutingPeer, type OaiRoutingResult } from "../oai-routing.js";
import { OaiJobPinStore } from "../oai-jobs.js";

function endpoint(path: string, method = "POST"): OaiEndpointPolicy {
  const result = resolveOaiEndpoint(method, path);
  if (!result.allowed) throw new Error(result.code);
  return result;
}
const peer = (nodeId: string, models?: string[], services: string[] = ["oai"]): OaiRoutingPeer => ({ nodeId, models, services });
const names = (r: OaiRoutingResult) => r.ok ? r.candidates.map(c => [c.peer.nodeId, c.mode]) : r.code;
const mp = "multipart/form-data; boundary=B";

describe("OAI provider routing", () => {
  // spec.md section 7; mistl src/ai/media.rs:841-865, relay.rs:3155-3257.
  it("routes video-model to the second provider and pins video_1 in that room", () => {
    const peers = [peer("first", ["other"]), peer("second", ["video-model"])];
    const r = routeOaiProviders(peers, endpoint("/videos"), { model: "video-model", random: () => 0 });
    expect(names(r)).toEqual([["second", "json"]]);
    if (!r.ok) throw new Error(r.code);
    const pins = new OaiJobPinStore(() => 0);
    const handle = pins.rememberCreation("test-room", "videos", { status: 202, body: { id: "video_1", status: "queued", progress: 0 } }, r.candidates[0].peer.nodeId);
    expect(handle).toEqual({ roomId: "test-room", family: "videos", id: "video_1", providerId: "second" });
    for (const [method, path] of [["GET", "/videos/video_1"], ["GET", "/videos/video_1/content?range=0-9"], ["DELETE", "/videos/video_1"]]) {
      const p = endpoint(path, method);
      const pinned = pins.lookup("test-room", p.jobFamily!, p.jobId!);
      expect(pinned).toEqual({ ok: true, value: handle });
      // Even a changed catalog must not route a job follow-up by model.
      expect(names(routeOaiProviders([peer("first", ["video-model"])], p))).toBe("REQUEST_REJECTED");
    }
  });

  // mistl src/ai/consumer.rs:1046-1148 (known model lists, including [] and absent service).
  it("distinguishes absent and explicitly empty model advertisements", () => {
    const p = endpoint("/embeddings");
    const opts = { model: "missing" };
    expect(names(routeOaiProviders([], p, opts))).toBe("PROVIDER_NOT_FOUND");
    expect(names(routeOaiProviders([peer("old")], p, opts))).toEqual([["old", "json"]]);
    expect(names(routeOaiProviders([peer("old"), peer("empty", [])], p, opts))).toBe("MODEL_NOT_FOUND");
    expect(names(routeOaiProviders([peer("one", ["a"]), peer("two", ["b"])], p, opts))).toBe("MODEL_NOT_FOUND");
    expect(names(routeOaiProviders([peer("one", ["a"]), peer("two", ["b"])], p, { model: "b" }))).toEqual([["two", "json"]]);
    expect(names(routeOaiProviders([peer("old"), peer("tts", ["a"], ["tts"])], p, opts))).toEqual([["old", "json"]]);
    expect(names(routeOaiProviders([{ nodeId: "default-hello" }], p, opts))).toBe("UNSUPPORTED_SERVICE");
    expect(names(routeOaiProviders([peer("empty-service", ["missing"], [])], p, opts))).toBe("UNSUPPORTED_SERVICE");
    expect(names(routeOaiProviders([peer("explicit", ["missing"]), peer("old")], p, opts))).toEqual([["explicit", "json"]]);
    expect(names(routeOaiProviders([peer("empty", [])], p, { model: "network-auto" }))).toEqual([["empty", "json"]]);
  });

  it("honors the explicitly selected peer without silently choosing a replacement", () => {
    const peers = [peer("first", ["other"]), peer("second", ["video-model"])];
    const p = endpoint("/videos");
    expect(names(routeOaiProviders(peers, p, { model: "video-model", providerId: "second" }))).toEqual([["second", "json"]]);
    expect(names(routeOaiProviders(peers, p, { model: "video-model", providerId: "first" }))).toBe("MODEL_NOT_FOUND");
    expect(names(routeOaiProviders(peers, p, { model: "video-model", providerId: "absent" }))).toBe("PROVIDER_NOT_FOUND");
    expect(names(routeOaiProviders(peers, p))).toBe("MISSING_REQUIRED_PARAMETER");
  });

  it("strictModel excludes unknown and empty catalogs without changing the legacy default", () => {
    const p = endpoint("/music");
    const opts = { model: "m", strictModel: true };
    expect(names(routeOaiProviders([peer("unknown")], p, opts))).toBe("MODEL_NOT_FOUND");
    expect(names(routeOaiProviders([peer("empty", [])], p, opts))).toBe("MODEL_NOT_FOUND");
    expect(names(routeOaiProviders([peer("unknown"), peer("exact", ["m"])], p, opts))).toEqual([["exact", "json"]]);
    expect(names(routeOaiProviders([peer("unknown")], p, { model: "m" }))).toEqual([["unknown", "json"]]);
    expect(names(routeOaiProviders([peer("exact", ["m"])], p, { ...opts, model: "network-auto" }))).toBe("MISSING_REQUIRED_PARAMETER");
  });

  // mistl src/ai/consumer.rs:513-611.
  it("requires dedicated Responses/Completions capability and a known model match", () => {
    for (const [path, service] of [["/responses", "oai_responses"], ["/completions", "oai_completions"]]) {
      const p = endpoint(path);
      const peers = [peer("wrong-service", ["model"]), peer("unknown", undefined, [service]), peer("correct", ["model"], [service])];
      expect(names(routeOaiProviders(peers, p, { model: "model" }))).toEqual([["correct", "json"]]);
      expect(names(routeOaiProviders(peers.slice(0, 1), p, { model: "model" }))).toBe("UNSUPPORTED_SERVICE");
      expect(names(routeOaiProviders(peers.slice(0, 2), p, { model: "model" }))).toBe("UNSUPPORTED_SERVICE");
      expect(names(routeOaiProviders(peers, p, { model: "absent" }))).toBe("MODEL_NOT_FOUND");
      expect(names(routeOaiProviders(peers, p, { model: "network-auto" }))).toBe("MISSING_REQUIRED_PARAMETER");
    }
  });

  it("prefers transparent chat; legacy buffered tunnel needs an explicit opt-in", () => {
    const p = endpoint("/chat/completions");
    const peers = [peer("old", ["m"]), peer("new", ["m"], ["oai_chat"]), peer("typed", ["m"], ["chat"])];
    expect(names(routeOaiProviders(peers, p, { model: "m" }))).toEqual([["new", "json"]]);
    expect(names(routeOaiProviders(peers, p, { model: "m", allowLegacyChat: true }))).toEqual([["new", "json"], ["old", "legacy-chat"]]);
    expect(names(routeOaiProviders([peers[0]], p, { model: "m" }))).toBe("UNSUPPORTED_SERVICE");
    expect(names(routeOaiProviders(peers, p, { model: "m", allowLegacyChat: true, contentType: "application/json; mistl-stream=1" }))).toEqual([["new", "json"]]);
  });

  // mistl src/ai/consumer.rs:615-670; relay.rs:679-744.
  it("prefers matching raw multipart, falls back only to defined legacy JSON adapters", () => {
    const peers = [peer("legacy", ["m"]), peer("modern", ["m"], ["oai_multipart"]), peer("unknown-modern", undefined, ["oai_multipart"])];
    for (const path of ["/images/edits", "/videos", "/music"]) {
      const r = routeOaiProviders(peers, endpoint(path), { model: "m", contentType: mp });
      expect(r.legacyMultipartFallback).toBe(true);
      expect(names(r)).toEqual([["modern", "multipart"], ["legacy", "legacy-multipart-json"]]);
      expect(names(routeOaiProviders([peers[0], peers[2]], endpoint(path), { model: "m", contentType: mp }))).toEqual([["legacy", "legacy-multipart-json"]]);
      expect(names(routeOaiProviders([peer("old")], endpoint(path), { model: "m", contentType: mp }))).toEqual([["old", "legacy-multipart-json"]]);
      expect(names(routeOaiProviders(peers, endpoint(path), { model: "absent", contentType: mp }))).toBe("MODEL_NOT_FOUND");
    }
    for (const path of ["/audio/translations", "/images/variations"]) {
      const r = routeOaiProviders(peers, endpoint(path), { model: "m", contentType: mp });
      expect(r.legacyMultipartFallback).toBe(false);
      expect(names(r)).toEqual([["modern", "multipart"]]);
      expect(names(routeOaiProviders([peers[0]], endpoint(path), { model: "m", contentType: mp }))).toBe("UNSUPPORTED_SERVICE");
      expect(names(routeOaiProviders(peers, endpoint(path), { model: "m", contentType: "application/json" }))).toBe("REQUEST_REJECTED");
    }
    expect(names(routeOaiProviders(peers, endpoint("/3d/generations"), { model: "m", contentType: mp }))).toBe("REQUEST_REJECTED");
  });

  it("randomizes only equally ranked candidates via injectable randomness", () => {
    const peers = [peer("old", ["m"]), peer("a", ["m"], ["oai_multipart"]), peer("b", ["m"], ["oai_multipart"])];
    const opts = { model: "m", contentType: mp };
    expect(names(routeOaiProviders(peers, endpoint("/videos"), { ...opts, random: () => 0 }))).toEqual([["b", "multipart"], ["a", "multipart"], ["old", "legacy-multipart-json"]]);
    expect(names(routeOaiProviders(peers, endpoint("/videos"), { ...opts, random: () => 0.999 }))).toEqual([["a", "multipart"], ["b", "multipart"], ["old", "legacy-multipart-json"]]);
  });
});
