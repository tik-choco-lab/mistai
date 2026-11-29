import { describe, expect, it } from "vitest";
import {
  extractOaiJobId, jobCreated, mergeOaiJobLists, OAI_JOB_LIMIT, OAI_JOB_TTL_MS, OAI_JOBS_PER_PEER,
  OaiJobBindingStore, OaiJobPinStore, oaiJobKey, relativizeOai3dJobUrls, validOaiJobId,
} from "../oai-jobs.js";

const A = "gen3d_0123456789abcdef0123456789abcdef";
const B = "gen3d_abcdef0123456789abcdef0123456789";
const targetA = { baseUrl: "https://example.test/v1", apiKey: "test-a", model: "model-a" };
const targetB = { ...targetA, apiKey: "test-b" };
const idAt = (n: number) => "gen3d_" + n.toString(16).padStart(32, "0");
const response = (id: string, status = 202) => ({ status, body: { id } });
const missing = { ok: false, status: 404, code: "NOT_FOUND" };

describe("OAI job ids and creation responses", () => {
  // mistl src/ai/oai_tunnel.rs:57-95, 1128-1144, 3083-3123; media.rs:155-161.
  it("validates exact 3D and media id alphabets and includes the media family in keys", () => {
    expect(validOaiJobId("3d", A)).toBe(true);
    for (const id of ["gen3d_invalid", A.toUpperCase(), A + "a", A + "\n", A.slice(0, -1), "gen3d_" + "F".repeat(32)]) expect(validOaiJobId("3d", id)).toBe(false);
    for (const family of ["videos", "music"] as const) {
      for (const id of ["job_1-A", "content", "x".repeat(128)]) expect(validOaiJobId(family, id)).toBe(true);
      for (const id of ["", "a.b", "a/b", "a%2Fb", "..", "あ", "job\n", "x".repeat(129)]) expect(validOaiJobId(family, id)).toBe(false);
    }
    expect(oaiJobKey("videos", "same-id")).toBe("/videos/same-id");
    expect(oaiJobKey("music", "same-id")).toBe("/music/same-id");
    expect(oaiJobKey("3d", A)).toBe(A);
  });

  // mistl src/ai/relay.rs:46-62, 3323-3340; oai_tunnel.rs:1027-1038;
  // media.rs:853 (the specification's video creation fixture).
  it("extracts IDs only on supported creation status codes and valid response bodies", () => {
    for (const status of [200, 202]) expect(extractOaiJobId("3d", response(A, status))).toBe(A);
    expect(extractOaiJobId("3d", response(A, 201))).toBeUndefined();
    for (const status of [200, 201, 202]) expect(extractOaiJobId("videos", response("video_1", status))).toBe("video_1");
    expect(extractOaiJobId("videos", { status: 202, body: '{"id":"video_1","status":"queued","progress":0}' })).toBe("video_1");
    expect(extractOaiJobId("music", { status: 201, body: new TextEncoder().encode('{"id":"same-id"}') })).toBe("same-id");
    for (const bad of [response("invalid"), response(A, 500), response(A, 204), { status: 202, body: "{" }, { status: 202, body: { id: 1 } }]) expect(extractOaiJobId("3d", bad)).toBeUndefined();
  });
});

describe("OAI consumer job pins", () => {
  // mistl src/ai/relay.rs:3155-3318, 3323-3340.
  it("scopes identical job IDs by room and family, and unpins only after delete/404", () => {
    const pins = new OaiJobPinStore(() => 0);
    pins.rememberCreation("room", "videos", response("same-id", 201), "video");
    pins.rememberCreation("room", "music", response("same-id", 201), "music");
    pins.rememberCreation("other", "videos", response("same-id"), "elsewhere");
    expect(pins.lookup("room", "videos", "same-id")).toMatchObject({ value: { providerId: "video" } });
    expect(pins.lookup("room", "music", "same-id")).toMatchObject({ value: { providerId: "music" } });
    expect(pins.lookup("other", "videos", "same-id")).toMatchObject({ value: { providerId: "elsewhere" } });
    expect(pins.lookup("room", "videos", "unknown")).toEqual(missing);
    expect(pins.providersForList("room", "music")).toEqual(["music"]);
    pins.forgetAfterResponse("room", "videos", "same-id", "DELETE", 500);
    expect(pins.lookup("room", "videos", "same-id").ok).toBe(true);
    pins.forgetAfterResponse("room", "videos", "same-id", "DELETE", 204);
    expect(pins.lookup("room", "videos", "same-id")).toEqual(missing);
    expect(pins.lookup("room", "music", "same-id").ok).toBe(true);
    pins.forgetAfterResponse("room", "music", "same-id", "GET", 404);
    expect(pins.providersForList("room", "music")).toEqual([]);
  });

  it("bounds pins per room and expires them at 25 hours", () => {
    let now = 0;
    const pins = new OaiJobPinStore(() => now);
    for (let n = 0; n <= OAI_JOB_LIMIT; n++) {
      pins.rememberCreation("room", "3d", response(idAt(n)), "p");
      now++;
    }
    expect(pins.lookup("room", "3d", idAt(0))).toEqual(missing);
    expect(pins.lookup("room", "3d", idAt(1)).ok).toBe(true);
    expect(pins.rememberCreation("room", "3d", response("invalid"), "p")).toBeUndefined();
    expect(pins.rememberCreation("room", "3d", response(A, 500), "p")).toBeUndefined();
    now += OAI_JOB_TTL_MS;
    expect(pins.providersForList("room", "3d")).toEqual([]);
  });

  // mistl src/ai/relay.rs:2510-2548 (list_unions_bound_routes_deduplicates_and_sorts).
  it("merges lists only from pinned providers, first duplicate wins and newest first", () => {
    const pins = new OaiJobPinStore();
    pins.pin("room", "3d", A, "a");
    pins.pin("room", "3d", B, "b");
    expect(pins.providersForList("room", "3d")).toEqual(["a", "b"]);
    const list = pins.mergeLists("room", "3d", [
      { providerId: "b", status: 200, body: { data: [{ id: A, created: 9, owner: "b" }, { id: B, created: 3 }] } },
      { providerId: "a", status: 200, body: { object: "list", data: [{ id: A, created: 1, owner: "a" }] } },
      { providerId: "unbound", status: 200, body: { data: [{ id: idAt(333), created: 100 }] } },
    ]);
    expect(list).toEqual({ object: "list", data: [{ id: B, created: 3 }, { id: A, created: 1, owner: "a" }] });
    expect(pins.mergeLists("other", "3d", [])).toEqual({ object: "list", data: [] });
  });
});

describe("OAI provider job bindings", () => {
  // mistl src/ai/oai_tunnel.rs:3544-3581 (job_bindings_are_bounded_expire_and_cannot_change_owner).
  it("evicts oldest jobs per peer and globally; rejects ownership collisions and expires at TTL", () => {
    let now = 0;
    const store = new OaiJobBindingStore<typeof targetA>(() => now);
    for (let n = 0; n < OAI_JOBS_PER_PEER; n++) {
      store.bind("3d", idAt(n), "a", targetA);
      now++;
    }
    store.bind("3d", A, "a", targetA);
    expect(store.size).toBe(OAI_JOBS_PER_PEER);
    expect(store.lookup("3d", idAt(0), "a")).toEqual(missing);
    expect(store.bind("3d", A, "attacker", targetB)).toBe(false);
    expect(store.lookup("3d", A, "attacker")).toEqual(missing);
    store.forget("3d", A, "attacker");
    expect(store.lookup("3d", A, "a")).toEqual({ ok: true, value: targetA });
    now += OAI_JOB_TTL_MS - 1;
    expect(store.lookup("3d", A, "a").ok).toBe(true);
    now++;
    expect(store.lookup("3d", A, "a")).toEqual(missing);
    expect(store.size).toBe(0);
    for (let n = 0; n < OAI_JOB_LIMIT; n++) {
      store.bind("3d", idAt(n), `peer${n}`, targetA);
      now++;
    }
    store.bind("3d", B, "new", targetB);
    expect(store.size).toBe(OAI_JOB_LIMIT);
    expect(store.lookup("3d", idAt(0), "peer0")).toEqual(missing);
  });

  // mistl src/ai/oai_tunnel.rs:3126-3256 (media_jobs_are_family_and_peer_bound), 849-879.
  it("binds per family even for identical upstream ids and invalidates on known deletion", () => {
    const store = new OaiJobBindingStore();
    expect(store.rememberCreation("videos", response("same-id", 201), "a", targetA)).toBe("same-id");
    expect(store.rememberCreation("music", response("same-id", 201), "b", targetB)).toBe("same-id");
    expect(store.lookup("videos", "same-id", "b")).toEqual(missing);
    expect(store.lookup("music", "same-id", "b")).toEqual({ ok: true, value: targetB });
    store.forgetAfterResponse("videos", "same-id", "a", "DELETE", 503);
    expect(store.lookup("videos", "same-id", "a").ok).toBe(true);
    store.forgetAfterResponse("videos", "same-id", "a", "DELETE", 200);
    expect(store.lookup("videos", "same-id", "a")).toEqual(missing);
    expect(store.lookup("music", "same-id", "b").ok).toBe(true);
    store.forgetAfterResponse("music", "same-id", "b", "GET", 404);
    expect(store.size).toBe(0);
  });

  // mistl src/ai/oai_tunnel.rs:1045-1109, 3417-3468 (distinct targets, skip failures).
  it("lists only caller-owned jobs from their bound upstream and deduplicates targets", () => {
    const store = new OaiJobBindingStore<typeof targetA>();
    store.bind("videos", "one", "peer", targetA);
    store.bind("videos", "two", "peer", { ...targetA, model: "different-model" });
    store.bind("videos", "three", "peer", targetB);
    store.bind("videos", "foreign", "other", targetA);
    store.bind("music", "music-job", "peer", targetA);
    expect(store.upstreamsForList("videos", "peer")).toEqual([targetA, targetB]);
    expect(store.upstreamsForList("videos", "unbound")).toEqual([]);
    expect(store.mergeLists("videos", "peer", [
      { upstream: targetA, status: 200, body: { data: [
        { id: "one", created_at: 10 }, { id: "two", created: 20 }, { id: "two", created_at: 50 },
        { id: "foreign", created_at: 100 }, { id: "unbound", created_at: 100 }, { id: "three", created_at: 100 }, { id: "music-job" },
      ] } },
      { upstream: targetB, status: 200, body: { data: [{ id: "three", created_at: 30 }, { id: "one", created_at: 100 }] } },
      { upstream: targetA, status: 503, body: { data: [{ id: "one", created_at: 100 }] } },
    ])).toEqual({ object: "list", data: [{ id: "three", created_at: 30 }, { id: "two", created: 20 }, { id: "one", created_at: 10 }] });
    expect(jobCreated({ created_at: 10, created: 20 }, "videos")).toBe(10);
    expect(jobCreated({ created_at: "bad", created: 20 }, "videos")).toBe(20);
    expect(jobCreated({ created_at: 10, created: 20 }, "3d")).toBe(20);
  });
});

describe("3D URL relativization", () => {
  // mistl src/ai/oai_tunnel.rs:2264-2294 (job_urls_are_relativized_in_jobs_sync_results_and_lists).
  it("rewrites existing data[].url fields in job, synchronous results and list responses", () => {
    const relative = `/3d/generations/${A}/content`;
    const job = { id: A, created: 1, data: [{ url: "https://upstream.test/result" }, { b64_json: "AA==" }] };
    expect(relativizeOai3dJobUrls(job).data).toEqual([{ url: relative }, { b64_json: "AA==" }]);
    expect(job.data[0].url).toBe("https://upstream.test/result");
    const sync = { id: A, data: [{ url: "upstream" }, { url: null }], seed: 42 };
    expect(relativizeOai3dJobUrls(sync)).toEqual({ id: A, data: [{ url: relative }, { url: relative }], seed: 42 });
    const invalid = { id: "gen3d_invalid", data: [{ url: "unchanged" }] };
    const list = { object: "list", data: [job, invalid] };
    expect(relativizeOai3dJobUrls(list).data).toEqual([{ ...job, data: [{ url: relative }, { b64_json: "AA==" }] }, invalid]);
    for (const shape of [null, [], { data: [{ url: "unchanged" }] }, invalid]) expect(relativizeOai3dJobUrls(shape)).toEqual(shape);
    expect(mergeOaiJobLists("3d", [{ status: 200, body: list }]).data).toEqual([{ ...job, data: [{ url: relative }, { b64_json: "AA==" }] }]);
  });
});
