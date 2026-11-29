// Every locally generated failure must be a MistaiError with a stable code,
// so apps can localize by mapping `code` instead of matching English text.

import { describe, expect, it, vi } from "vitest";
import { MistaiError, isAuthorizationError, remoteErrorScope } from "../errors.js";
import { MESSAGES_EN, MESSAGES_JA, REMOTE_ERROR_MESSAGES, formatMistaiError } from "../messages.js";
import { appMessages } from "../preact/catalogs/app.js";
import { ConsumerService } from "../consumer.js";
import { VoiceConsumerService } from "../voice-consumer.js";
import { fetchModels } from "../openai.js";
import type { ProtocolMessage } from "../protocol.js";

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    return err instanceof MistaiError ? err.code : undefined;
  }
}

describe("MistaiError codes", () => {
  it("consumer request timeout carries REQUEST_TIMEOUT", async () => {
    vi.useFakeTimers();
    const consumer = new ConsumerService(() => {});
    const promise = consumer.request("p1", [{ role: "user", content: "hi" }], { timeoutMs: 10 });
    promise.catch(() => {}); // avoid unhandled rejection before the assertion awaits it
    vi.advanceTimersByTime(10);
    expect(await codeOf(promise)).toBe("REQUEST_TIMEOUT");
    vi.useRealTimers();
  });

  it("llm_error from the provider carries REMOTE_ERROR", async () => {
    const sent: ProtocolMessage[] = [];
    const consumer = new ConsumerService((_to, msg) => sent.push(msg));
    const promise = consumer.request("p1", [{ role: "user", content: "hi" }]);
    const id = (sent[0] as { id: string }).id;
    consumer.handleMessage({ v: 1, type: "llm_error", id, message: "boom" });
    expect(await codeOf(promise)).toBe("REMOTE_ERROR");
  });

  it("oversized TTS text carries TTS_TEXT_TOO_LONG", async () => {
    const voice = new VoiceConsumerService(() => {}, { maxTtsTextChars: 4 });
    expect(await codeOf(voice.requestTts("p1", { text: "too long" }))).toBe("TTS_TEXT_TOO_LONG");
  });

  it("fetchModels non-ok response carries UPSTREAM_HTTP_ERROR with status details", async () => {
    const fetchFn = vi.fn(async () => new Response("unauthorized", { status: 401 }));
    try {
      await fetchModels({ baseUrl: "https://api.example.com/v1", apiKey: "k" }, fetchFn as unknown as typeof fetch);
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(MistaiError);
      expect((err as MistaiError).code).toBe("UPSTREAM_HTTP_ERROR");
      expect((err as MistaiError).details).toEqual({ status: 401 });
    }
  });
});

describe("P2P remote errors", () => {
  // spec.md §3 vectors; wire handling itself is a separate integration task.
  it.each([
    ['{"v":1,"type":"voice_error","id":"a1","message":"no voice here","code":"unsupported_service"}', "UNSUPPORTED_SERVICE"],
    ['{"v":1,"type":"oai_error","id":"o1","message":"model_not_shared","code":"model_not_shared"}', "MODEL_NOT_SHARED"],
    ['{"v":1,"type":"llm_error","id":"a1","message":"Usage limit exceeded","code":"usage_limit_exceeded"}', "USAGE_LIMIT_EXCEEDED"],
  ])("converts vector %s to %s", (json, expected) => {
    const { message, code } = JSON.parse(json) as { message: string; code: string };
    const err = MistaiError.fromRemote(message, code);
    expect(err).toBeInstanceOf(MistaiError);
    expect(err).toMatchObject({ code: expected, message, remoteCode: code, details: { code } });
  });

  it.each([
    ["unsupported_service", "UNSUPPORTED_SERVICE", "provider"],
    ["model_not_shared", "MODEL_NOT_SHARED", "provider"],
    ["forbidden", "FORBIDDEN", "authorization"],
    ["usage_limit_exceeded", "USAGE_LIMIT_EXCEEDED", "authorization"],
    ["unsupported_path", "UNSUPPORTED_PATH", "request"],
    ["request_rejected", "REQUEST_REJECTED", "request"],
    ["request_too_large", "REQUEST_TOO_LARGE", "request"],
  ] as const)("classifies %s as %s (%s)", (wire, code, scope) => {
    const err = MistaiError.fromRemote("remote message", wire);
    expect(err.code).toBe(code);
    expect(remoteErrorScope(err)).toBe(scope);
    expect(isAuthorizationError(err)).toBe(scope === "authorization");
    expect(remoteErrorScope(new MistaiError("REMOTE_ERROR", "legacy", { code: wire }))).toBe(scope);
  });

  it.each(["new_code", "Forbidden", "constructor", "__proto__", "", "response_too_large", "unauthorized", "scope_required"])(
    "preserves unknown wire code %j without classifying it",
    (wire) => {
      const details = { code: "forbidden", providerId: "p1" };
      const err = MistaiError.fromRemote("remote message", wire, details);
      expect(err).toMatchObject({
        code: "REMOTE_ERROR", message: "remote message", remoteCode: wire,
        details: { code: wire, providerId: "p1" },
      });
      expect(details.code).toBe("forbidden");
      expect(remoteErrorScope(err)).toBe("unknown");
      expect(isAuthorizationError(err)).toBe(false);
      expect(formatMistaiError(err, MESSAGES_JA)).toBe("remote message");
    },
  );

  it("preserves missing-code behavior and optional details", () => {
    const err = MistaiError.fromRemote("remote message");
    expect(err.code).toBe("REMOTE_ERROR");
    expect(err.remoteCode).toBeUndefined();
    expect(err.details).toBeUndefined();
    expect(remoteErrorScope(err)).toBe("unknown");
    expect(MistaiError.fromRemote("remote message", undefined, { providerId: "p1" }).details)
      .toEqual({ providerId: "p1" });
  });

  it.each([null, undefined, "forbidden", new Error("forbidden"), new MistaiError("REQUEST_TIMEOUT", "timeout")])(
    "does not classify unrelated errors: %j",
    (err) => {
      expect(remoteErrorScope(err)).toBe("unknown");
      expect(isAuthorizationError(err)).toBe(false);
    },
  );

  it("localizes known remote errors in all four UI locales", () => {
    const err = MistaiError.fromRemote("Access denied", "forbidden");
    expect(formatMistaiError(err, MESSAGES_EN)).toBe(REMOTE_ERROR_MESSAGES.en.FORBIDDEN);
    expect(formatMistaiError(err, MESSAGES_JA)).toBe(REMOTE_ERROR_MESSAGES.ja.FORBIDDEN);
    for (const locale of ["en", "ja", "zh-CN", "zh-TW"] as const) {
      for (const code of Object.keys(REMOTE_ERROR_MESSAGES.en) as (keyof typeof REMOTE_ERROR_MESSAGES.en)[]) {
        const key = `network-error-${code.toLowerCase().replaceAll("_", "-")}` as keyof typeof appMessages.en;
        expect(appMessages[locale][key]).toBe(REMOTE_ERROR_MESSAGES[locale][code]);
        expect(appMessages[locale][key]).not.toBe("");
      }
    }
  });
});
