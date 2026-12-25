import { describe, expect, it } from "vitest";
import {
  extractOaiModel, OAI_MAX_BODY_BYTES, OAI_MAX_GEN3D_JSON_BYTES, OAI_MAX_GEN3D_MULTIPART_BYTES,
  OAI_MAX_IMAGE_JSON_BYTES, OAI_MAX_IMAGE_MULTIPART_BYTES, OAI_MAX_JSON_BODY_BYTES,
  OAI_MAX_TUNNEL_BYTES, oaiDeadlineMs, oaiRequestMaxBytes, oaiRequiredService, oaiUpstreamPath, resolveOaiEndpoint,
  type OaiEndpointPolicy,
} from "../oai-endpoints.js";

const ID = "gen3d_0123456789abcdef0123456789abcdef";
const mp = 'multipart/form-data; boundary="B"';
function endpoint(method: string, path: string): OaiEndpointPolicy {
  const result = resolveOaiEndpoint(method, path);
  if (!result.allowed) throw new Error(`${method} ${path}: ${result.code}`);
  return result;
}

describe("OAI endpoint policy", () => {
  // mistl src/ai/endpoints.rs:320-408 (endpoint_table_lookup_and_surfaces).
  it("matches the tunnel allowlist, endpoint model and caps", () => {
    const cases = [
      ["GET", "/models", "models", "oai", false, "none"],
      ["POST", "/chat/completions", "chat", "oai_chat", false, "json"],
      ["POST", "/systemone", "systemone", "oai", false, "json"],
      ["POST", "/embeddings", "embeddings", "oai", false, "json"],
      ["POST", "/moderations", "moderations", "oai", true, "json"],
      ["POST", "/completions", "completions", "oai_completions", true, "json"],
      ["POST", "/responses", "responses", "oai_responses", true, "json"],
      ["POST", "/images/generations", "images", "oai", true, "json"],
      ["POST", "/images/edits", "images", "oai", true, "json-or-multipart"],
      ["POST", "/images/variations", "images", "oai_multipart", true, "multipart"],
      ["POST", "/audio/translations", "audio_translations", "oai_multipart", true, "multipart"],
      ["POST", "/videos", "videos", "oai", true, "json-or-multipart"],
      ["POST", "/music", "music", "oai", true, "json-or-multipart"],
      ["POST", "/3d/generations", "3d", "oai", true, "json"],
      ["POST", "/game/act", "game", "oai", true, "json"],
      ["POST", "/motion/inbetween", "motion", "oai", true, "json"],
      ["GET", "/motion/clips?model=m", "motion", "oai", true, "none"],
      ["GET", "/motion/skeletons/m", "motion", "oai", true, "none"],
    ] as const;
    for (const [method, path, family, requiredService, requiresModel, bodyKind] of cases) {
      expect(endpoint(method, path)).toMatchObject({ family, requiredService, requiresModel, bodyKind });
    }
    const embeddings = endpoint("POST", "/embeddings");
    expect(embeddings.requiresRelayModel).toBe(true);
    expect(embeddings.jsonMaxBytes).toBe(OAI_MAX_JSON_BODY_BYTES);
    expect(endpoint("POST", "/moderations").jsonMaxBytes).toBe(OAI_MAX_JSON_BODY_BYTES);
    expect(endpoint("POST", "/images/edits")).toMatchObject({ jsonMaxBytes: OAI_MAX_IMAGE_JSON_BYTES,
      multipartMaxBytes: OAI_MAX_IMAGE_MULTIPART_BYTES, legacyMultipartFallback: true });
    expect(endpoint("POST", "/3d/generations")).toMatchObject({ jsonMaxBytes: OAI_MAX_GEN3D_JSON_BYTES,
      multipartMaxBytes: OAI_MAX_GEN3D_MULTIPART_BYTES, httpMultipartConversion: true });
    expect(endpoint("POST", "/game/act").httpMultipartConversion).toBe(true);
    expect(oaiRequestMaxBytes(endpoint("POST", "/audio/translations"), mp)).toBe(OAI_MAX_BODY_BYTES);
    expect(oaiRequestMaxBytes(endpoint("POST", "/images/variations"), mp)).toBe(OAI_MAX_TUNNEL_BYTES);
    expect(oaiRequestMaxBytes(endpoint("POST", "/images/variations"))).toBe(0);
    expect(oaiRequestMaxBytes(endpoint("POST", "/images/edits"))).toBe(OAI_MAX_TUNNEL_BYTES);
    expect(oaiRequestMaxBytes(embeddings)).toBe(OAI_MAX_JSON_BODY_BYTES);
    expect(oaiRequestMaxBytes(embeddings, "application/json", "direct-tunnel")).toBe(OAI_MAX_TUNNEL_BYTES);
    expect(oaiRequiredService(endpoint("POST", "/images/edits"), mp)).toBe("oai_multipart");
    expect(oaiRequestMaxBytes(endpoint("POST", "/3d/generations"), mp)).toBe(0);
    expect(oaiRequestMaxBytes(endpoint("POST", "/game/act"), mp)).toBe(0);
  });

  it("does not normalize local-only, unrecognized or malformed paths into allowed ones", () => {
    // mistl src/ai/endpoints.rs:365-399; oai_tunnel.rs:3469-3540.
    for (const path of ["/unknown", "/embeddings/extra", "/moderations-extra", "/videosx", "/responses/response-id", "/health", "/api/ps", "/models/m", "/audio/voices", "/audio/speech", "/audio/transcriptions", "/v1/models", "models", "/models/", "//models", "/models?x=y"]) {
      expect(resolveOaiEndpoint("GET", path).allowed, path).toBe(false);
    }
    for (const [method, path] of [["DELETE", "/3d/generations"], ["POST", `/3d/generations/${ID}`], ["DELETE", `/3d/generations/${ID}/content`], ["GET", "/moderations"], ["GET", "/responses"], ["get", "/models"], ["POST", "/embeddings?extra=1"]]) {
      expect(resolveOaiEndpoint(method, path).allowed, `${method} ${path}`).toBe(false);
    }
    expect(resolveOaiEndpoint("GET", "/3d/generations/invalid")).toEqual({ allowed: false, code: "NOT_FOUND", status: 404 });
    expect(resolveOaiEndpoint("GET", "/" + "あ".repeat(86))).toMatchObject({ code: "REQUEST_TOO_LARGE" });
  });

  // mistl src/ai/oai_tunnel.rs:3083-3123 (media_job_paths_queries_and_deadlines).
  it("distinguishes family operations and normalizes only the content range", () => {
    for (const family of ["videos", "music"] as const) {
      const path = `/${family}/job_1-A/content`;
      for (const query of ["variant=preview&range=0-9", "range=0-9&variant=preview"]) {
        expect(endpoint("GET", `${path}?${query}`)).toMatchObject({
          family, jobFamily: family, jobOperation: "content", jobId: "job_1-A", requiresModel: false,
          upstreamPath: `${path}?variant=preview`, range: [0n, 9n], variant: "preview", bodyKind: "none", timeoutMs: 300_000,
        });
      }
      for (const query of ["", "variant=", "variant=ABC", "variant=a-b", "variant=x&variant=y", "range=1-0", "range=0-1&range=2-3", "range=0-8388608", "x=y", "variant=x&", "variant=%61", "range=-1-2", "range=1-2\n", "range=18446744073709551616-18446744073709551616"]) {
        expect(resolveOaiEndpoint("GET", `${path}?${query}`).allowed, query).toBe(false);
      }
      expect(resolveOaiEndpoint("GET", `/${family}?variant=x`).allowed).toBe(false);
      expect(resolveOaiEndpoint("GET", `/${family}/job?range=0-9`).allowed).toBe(false);
      for (const id of ["", "a.b", "a/b", "a%2Fb", "..", "あ", "x".repeat(129)]) {
        expect(resolveOaiEndpoint("GET", `/${family}/${id}`).allowed, id).toBe(false);
      }
      expect(endpoint("GET", `/${family}/content`).jobOperation).toBe("status");
      expect(endpoint("DELETE", `/${family}/job`).jobOperation).toBe("delete");
      expect(endpoint("GET", `/${family}`).jobOperation).toBe("list");
      expect(endpoint("POST", `/${family}`).createsJob).toBe(true);
      expect(endpoint("GET", `${path}?range=9007199254740993-9007199254740999`).range).toEqual([9007199254740993n, 9007199254740999n]);
      expect(resolveOaiEndpoint("DELETE", path).allowed).toBe(false);
    }
    expect(endpoint("GET", `/3d/generations/${ID}/content?range=0-8388607`).range).toEqual([0n, 8388607n]);
    expect(resolveOaiEndpoint("GET", `/3d/generations/${ID}/content?variant=preview`).allowed).toBe(false);
  });

  // mistl src/ai/oai_tunnel.rs:2205-2261 (relay_deadlines_distinguish_sync_background_and_content).
  it("uses the appropriate deadlines, including background 3D", () => {
    expect(endpoint("POST", "/game/act").timeoutMs).toBe(120_000);
    for (const [method, path] of [["POST", "/motion/inbetween"], ["GET", "/motion/clips?model=motion-model"], ["GET", "/motion/skeletons/motion-model"]]) {
      expect(endpoint(method, path).timeoutMs).toBe(300_000);
    }
    for (const path of ["/images/edits", "/images/generations", "/images/variations"]) expect(endpoint("POST", path).timeoutMs).toBe(600_000);
    for (const family of ["videos", "music"]) {
      expect(endpoint("POST", `/${family}`).timeoutMs).toBe(300_000);
      expect(endpoint("GET", `/${family}`).timeoutMs).toBe(120_000);
    }
    const generation = endpoint("POST", "/3d/generations");
    for (const body of [{}, { background: false }, { background: "true" }]) expect(oaiDeadlineMs(generation, body)).toBe(2_100_000);
    expect(oaiDeadlineMs(generation, { background: true })).toBe(120_000);
    expect(oaiDeadlineMs(generation, '{"background":true}')).toBe(120_000);
    expect(endpoint("GET", `/3d/generations/${ID}/content?range=0-9`).timeoutMs).toBe(300_000);
    expect(endpoint("GET", "/3d/generations").timeoutMs).toBe(120_000);
  });

  // mistl src/ai/oai_tunnel.rs:2322-2354, 2368-2374.
  it("extracts motion catalog models while retaining the clips query", () => {
    const clips = endpoint("GET", "/motion/clips?tag=a+b&model=motion%2Dmodel");
    expect(clips.upstreamPath).toBe("/motion/clips?tag=a+b&model=motion%2Dmodel");
    expect(extractOaiModel(clips)).toEqual({ ok: true, model: "motion-model" });
    expect(extractOaiModel(endpoint("GET", "/motion/skeletons/motion%2Dmodel"))).toEqual({ ok: true, model: "motion-model" });
    expect(oaiUpstreamPath(endpoint("GET", "/motion/skeletons/motion%2Dmodel"), "resolved+motion model")).toBe("/motion/skeletons/resolved%2Bmotion%20model");
    expect(oaiUpstreamPath(clips, "resolved+motion model")).toBe(clips.path);
    expect(extractOaiModel(endpoint("GET", "/motion/clips?model=a+b"))).toEqual({ ok: true, model: "a b" });
    expect(extractOaiModel(endpoint("GET", "/motion/skeletons/a+b"))).toEqual({ ok: true, model: "a+b" });
    for (const path of ["/motion/clips?model=a&model=b", "/motion/clips?model=%", "/motion/clips?model=a#b", "/motion/skeletons/%2F", "/motion/skeletons/%2e%2e", "/motion/skeletons/a/b", "/motion/skeletons/a?foo=bar",
      "/motion/skeletons/..\\..\\..\\admin", "/motion/skeletons/a\\b", "/motion/skeletons/.\t.", "/motion/skeletons/.\n.", "/motion/skeletons/a#b", "/motion/skeletons/a b",
      "/motion/clips?model=a&mo\tdel=b", "/motion/clips?model=a&mo\ndel=b", "/motion/clips?model=a&\rmodel=b"]) {
      expect(resolveOaiEndpoint("GET", path)).toMatchObject({ allowed: false, code: "REQUEST_REJECTED" });
    }
    expect(resolveOaiEndpoint("GET", "/motion/clips")).toMatchObject({ status: 400, code: "MISSING_REQUIRED_PARAMETER" });
    expect(resolveOaiEndpoint("GET", "/motion/clips?model=%20")).toMatchObject({ status: 400, code: "MISSING_REQUIRED_PARAMETER" });
  });
});

describe("OAI request model extraction", () => {
  // mistl src/ai/media.rs:761-773 (generate_body_forces_model_and_image_format):
  // its final image JSON is what the tunnel model inspector receives.
  it("reads final JSON model without altering other payload fields", () => {
    const body = { model: "image-model", response_format: "b64_json", prompt: "test", n: 2 };
    const p = endpoint("POST", "/images/generations");
    expect(extractOaiModel(p, body)).toEqual({ ok: true, model: "image-model" });
    expect(extractOaiModel(p, new TextEncoder().encode(JSON.stringify(body)))).toEqual({ ok: true, model: "image-model" });
    expect(body).toEqual({ model: "image-model", response_format: "b64_json", prompt: "test", n: 2 });
  });

  // mistl src/ai/oai_tunnel.rs:2894-2938, 3469-3509.
  it("requires explicit media models while keeping legacy embedding defaults", () => {
    const p = endpoint("POST", "/3d/generations");
    for (const body of ["[]", "null", "", "{invalid"]) expect(extractOaiModel(p, body)).toMatchObject({ ok: false, code: "REQUEST_REJECTED" });
    for (const body of [{}, { model: null }, { model: 42 }, { model: " " }]) expect(extractOaiModel(p, body)).toMatchObject({ ok: false, code: "MISSING_REQUIRED_PARAMETER" });
    expect(extractOaiModel(endpoint("POST", "/embeddings"), { input: "hello" })).toEqual({ ok: true });
    expect(extractOaiModel(endpoint("POST", "/moderations"), { input: "hello" })).toMatchObject({ ok: false, code: "MISSING_REQUIRED_PARAMETER" });
  });

  // mistl src/ai/multipart.rs:281-310; endpoints.rs:337-363.
  it("inspects the one explicit text part without interpreting binary parts", () => {
    const encode = (s: string) => new TextEncoder().encode(s);
    const a = encode('--B\r\nContent-Disposition: form-data; name="image[]"; filename="one;two.png"\r\n\r\n');
    const b = new Uint8Array([0, 45, 45, 66, 255]);
    const c = encode('\r\n--B\r\nContent-Disposition: form-data; name="model"\r\n\r\nalias\r\n--B--\r\n');
    const body = new Uint8Array(a.length + b.length + c.length);
    body.set(a); body.set(b, a.length); body.set(c, a.length + b.length);
    const before = body.slice();
    expect(extractOaiModel(endpoint("POST", "/images/edits"), body, mp)).toEqual({ ok: true, model: "alias" });
    expect(body).toEqual(before);
  });

  it("rejects missing, duplicate, file, non-text and malformed multipart models", () => {
    const p = endpoint("POST", "/videos");
    const part = (params: string, payload: string, headers = "") => `--B\r\nContent-Disposition: form-data; ${params}\r\n${headers}\r\n${payload}\r\n`;
    const model = part('name="model"', "alias");
    const closing = "--B--\r\n";
    for (const body of [model + model + closing, model, part('name="model"; filename="a.txt"', "alias") + closing,
      part('name="model"', "alias", "Content-Type: application/json\r\n") + closing,
      part('name="model"', "alias", "Content-Transfer-Encoding: base64\r\n") + closing,
      part('name="model"', "a\nb") + closing]) {
      expect(extractOaiModel(p, body, mp)).toMatchObject({ ok: false, code: "REQUEST_REJECTED" });
    }
    expect(extractOaiModel(p, model + closing, "multipart/form-data; boundary=B; boundary=C")).toMatchObject({ ok: false, code: "REQUEST_REJECTED" });
    for (const body of [part('name="image"', "a") + closing, part('name="model"', " ") + closing]) {
      expect(extractOaiModel(p, body, mp)).toMatchObject({ ok: false, code: "MISSING_REQUIRED_PARAMETER" });
    }
    expect(extractOaiModel(endpoint("POST", "/audio/translations"), { model: "m" })).toMatchObject({ ok: false, code: "REQUEST_REJECTED" });
    expect(extractOaiModel(endpoint("POST", "/game/act"), model + closing, mp)).toMatchObject({ ok: false, code: "REQUEST_REJECTED" });
  });
});
