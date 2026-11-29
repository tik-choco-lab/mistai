import { describe, expect, it } from "vitest";
import { buildMultipart, isMultipart, legacyMultipartJson, multipartBoundary, parseMultipart, rewriteMultipartModel, type OaiMultipartPart } from "../oai-multipart.js";
import { MAX_OAI_BYTES } from "../oai-chunks.js";

const enc = (s: string) => new TextEncoder().encode(s);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const join = (...segments: Uint8Array[]): Uint8Array => {
  const result = new Uint8Array(segments.reduce((n, s) => n + s.length, 0));
  let pos = 0;
  for (const segment of segments) { result.set(segment, pos); pos += segment.length; }
  return result;
};
const ct = "multipart/form-data; boundary=B";
const field = (name: string, value: string): OaiMultipartPart => ({ name, bytes: enc(value) });

describe("OAI multipart", () => {
  // mistl develop src/ai/multipart.rs:281-295.
  it("preserves binary and quoted headers; rewrites only model bytes", () => {
    const prefix = enc('--B\r\nContent-Disposition: form-data; name="image[]"; filename="one;two.png"\r\n\r\n');
    const binary = Uint8Array.of(0, 45, 45, 66, 255);
    const middle = enc('\r\n--B\r\nContent-Disposition: form-data; name="model"\r\n\r\n');
    const suffix = enc("\r\n--B--\r\n");
    const body = join(prefix, binary, middle, enc("alias"), suffix);
    const form = parseMultipart(body, 'multipart/form-data; boundary="B"');
    expect(form.model).toBe("alias");
    expect(form.parts[0].fileName).toBe("one;two.png");
    expect(form.parts[0].bytes).toEqual(binary);
    expect(rewriteMultipartModel(form, "upstream-model", 1024)).toEqual(join(prefix, binary, middle, enc("upstream-model"), suffix));
    expect(form.model).toBe("alias");
    expect(body).toEqual(join(prefix, binary, middle, enc("alias"), suffix));
  });

  // mistl develop src/ai/multipart.rs:297-311.
  it("rejects duplicate model, missing closing delimiter and excess rewrite bytes", () => {
    const part = enc('--B\r\nContent-Disposition: form-data; name="model"\r\n\r\nalias\r\n');
    const closing = enc("--B--\r\n");
    expect(() => parseMultipart(join(part, part, closing), ct)).toThrow("duplicate multipart model");
    expect(() => parseMultipart(part, ct)).toThrow("invalid multipart form");
    const body = join(part, closing);
    const form = parseMultipart(body, ct);
    expect(() => rewriteMultipartModel(form, "longer-model", body.length)).toThrow("request_too_large");
    expect(() => parseMultipart(body, "multipart/form-data; boundary=B; boundary=C")).toThrow();
  });

  // mistl develop src/ai/api_server.rs:5442-5461.
  it("reads case-insensitive bare and quoted boundaries", () => {
    expect(multipartBoundary("multipart/form-data; boundary=abc123")).toBe("abc123");
    expect(multipartBoundary('multipart/form-data; charset=utf-8; boundary="a b"')).toBe("a b");
    expect(multipartBoundary("Multipart/Form-Data; BOUNDARY=xyz")).toBe("xyz");
    expect(isMultipart(" Multipart/Form-Data ; boundary=B")).toBe(true);
    for (const invalid of ["application/json", "multipart/form-data", "multipart/form-data; boundary=", 'multipart/form-data; boundary="bad "', "multipart/form-data; boundary=" + "b".repeat(71), "multipart/form-data; boundary=B\r\nX: x", "multipart/form-data; boundary=B; BOUNDARY=B"]) {
      expect(() => multipartBoundary(invalid)).toThrow();
    }
    expect(multipartBoundary("multipart/form-data; boundary=" + "B".repeat(70))).toHaveLength(70);
  });

  // mistl develop src/ai/api_server.rs:5465-5513.
  it("parses file plus text and keeps CRLF/dashes/non-UTF8 in binary", () => {
    const body = enc('--B\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\nContent-Type: audio/wav\r\n\r\nRIFFDATA\r\n--B\r\nContent-Disposition: form-data; name="model"\r\n\r\nstt-model\r\n--B--\r\n');
    const { parts, model } = parseMultipart(body, ct);
    expect(parts.map(p => p.name)).toEqual(["file", "model"]);
    expect(parts[0]).toMatchObject({ fileName: "clip.wav", contentType: "audio/wav", bytes: enc("RIFFDATA") });
    expect(model).toBe("stt-model");
    const binary = Uint8Array.of(0, 13, 10, 45, 45, 255, 0, 26);
    const built = buildMultipart([{ name: "file", fileName: "a.bin", bytes: binary }], "B");
    expect(parseMultipart(built.body, built.contentType).parts[0].bytes).toEqual(binary);
  });

  it("keeps repeated non-model parts, filename quoting, and delimiter lookalikes", () => {
    const bytes = join(enc("one\r\n--B-invalid\r\n--B--x\r\n"), Uint8Array.of(0xff, 0), enc("\r\n"));
    const input = [field("model", "  alias  "), { name: "image[]", fileName: 'a;"\\.png', contentType: "image/png", bytes }, { name: "image[]", fileName: "b.png", bytes: Uint8Array.of(1, 0) }, field("prompt", "first"), field("prompt", "second")];
    const built = buildMultipart(input, "B");
    const form = parseMultipart(built.body, built.contentType);
    expect(form.model).toBe("  alias  ");
    expect(form.parts.map(({ name, fileName, contentType, bytes }) => ({ name, fileName, contentType, bytes }))).toEqual(input.map(p => ({ name: p.name, fileName: (p as OaiMultipartPart).fileName, contentType: (p as OaiMultipartPart).contentType, bytes: p.bytes })));
    expect(() => buildMultipart([{ name: "file", bytes: enc("a\r\n--B\r\n") }], "B")).toThrow();
    const decorated = join(enc("preamble\r\n"), built.body, enc("epilogue"));
    const decoratedForm = parseMultipart(decorated, built.contentType);
    const modelPart = decoratedForm.modelPart!;
    expect(rewriteMultipartModel(decoratedForm, "upstream")).toEqual(join(decorated.subarray(0, modelPart.payloadStart), enc("upstream"), decorated.subarray(modelPart.payloadEnd)));
  });

  it("requires model to be a single plain UTF-8 text part, not a file or encoded part", () => {
    const bodyOf = (headers: string, bytes = enc("m")) => join(enc(`--B\r\n${headers}\r\n\r\n`), bytes, enc("\r\n--B--\r\n"));
    const disposition = 'Content-Disposition: form-data; name="model"';
    for (const header of [disposition + '; filename="m"', disposition + "; filename*=utf-8''m", disposition + "\r\nContent-Transfer-Encoding: base64", disposition + "\r\nContent-Type: application/json", disposition + '; name="model"', disposition + "; name*=utf-8''model"]) {
      expect(() => parseMultipart(bodyOf(header), ct)).toThrow();
    }
    expect(() => parseMultipart(bodyOf(disposition, Uint8Array.of(255)), ct)).toThrow();
    expect(() => parseMultipart(bodyOf(disposition, enc("m\n")), ct)).toThrow();
    expect(parseMultipart(bodyOf(disposition + "\r\nContent-Type: Text/Plain; charset=utf-8"), ct).model).toBe("m");
    expect(parseMultipart(bodyOf(disposition, enc("  ")), ct).model).toBeUndefined();
    expect(parseMultipart(bodyOf(disposition, enc("x".repeat(65536))), ct).model?.length).toBe(65536);
    expect(() => parseMultipart(bodyOf(disposition, enc("x".repeat(65537))), ct)).toThrow("invalid multipart model");
    const form = parseMultipart(bodyOf(disposition), ct);
    for (const value of ["", "  ", "x\r\n", "x".repeat(65537)]) expect(() => rewriteMultipartModel(form, value)).toThrow("invalid resolved model");
    expect(() => rewriteMultipartModel(parseMultipart(enc("--B--\r\n"), ct), "m")).toThrow("model is required");
  });

  // mistl develop src/ai/api_server.rs:3672-3720; 1477-1546.
  it("converts only image edits and media creates using legacy field typing", () => {
    for (const background of ["transparent", "true", "42"]) {
      const form = buildMultipart([{ name: "image", fileName: "i.png", bytes: enc("PNG") }, field("model", "image-model"), field("scale", "2.5"), field("response_format", "binary"), field("output_format", "png"), field("background", background), field("keep_alive", "120"), field("enabled", "true"), field("user", "false"), field("other", '{"a":1}')], "b");
      expect(JSON.parse(text(legacyMultipartJson("/images/edits", form.body, form.contentType)))).toEqual({ image: "data:image/png;base64,UE5H", model: "image-model", scale: 2.5, response_format: "binary", output_format: "png", background, keep_alive: "120", enabled: true, user: "false", other: '{"a":1}' });
    }
    const media = buildMultipart([field("model", "42"), field("prompt", "true"), field("size", "720"), field("seconds", "4"), field("seed", "12"), field("flag", "false"), { name: "input_reference", fileName: "a.bin", bytes: Uint8Array.of(0, 1, 2, 255) }, { name: "audio", fileName: "a.wav", contentType: "audio/wav", bytes: enc("RIFF") }], "B");
    for (const path of ["/videos", "/music"] as const) expect(JSON.parse(text(legacyMultipartJson(path, media.body, media.contentType)))).toEqual({ model: "42", prompt: "true", size: "720", seconds: "4", seed: 12, flag: false, input_reference: "data:application/octet-stream;base64,AAEC/w==", audio: "data:audio/wav;base64,UklGRg==" });
    for (const path of ["/images/variations", "/audio/translations", "/3d/generations", "/videos/id"]) expect(() => legacyMultipartJson(path, media.body, media.contentType)).toThrow("unsupported multipart fallback");
  });

  // mistl develop src/ai/api_server.rs:3920-3948 (legacy duplicate/text rules).
  it("rejects duplicate fields, missing image, invalid or oversized legacy text", () => {
    for (const parts of [[field("image", "a"), field("image", "b")], [field("image", "a"), field("seed", "1"), field("seed", "2")], [field("image", "a"), field("user", "x".repeat(65537))], [field("image", "a"), { name: "user", bytes: Uint8Array.of(255) }], [field("model", "m")]]) {
      const form = buildMultipart(parts, "B");
      expect(() => legacyMultipartJson("/images/edits", form.body, form.contentType)).toThrow();
    }
  });

  it("enforces room cap on input and also after model and legacy conversions", () => {
    const template = buildMultipart([field("model", "m"), { name: "image", bytes: new Uint8Array(0) }], "B");
    const exact = buildMultipart([field("model", "m"), { name: "image", bytes: new Uint8Array(MAX_OAI_BYTES - template.body.length) }], "B");
    expect(exact.body.length).toBe(MAX_OAI_BYTES);
    expect(() => rewriteMultipartModel(parseMultipart(exact.body, exact.contentType), "mm")).toThrow("request_too_large");
    expect(() => parseMultipart(new Uint8Array(MAX_OAI_BYTES + 1), ct)).toThrow("request_too_large");
    const expanded = buildMultipart([{ name: "image", bytes: new Uint8Array(MAX_OAI_BYTES / 4 * 3) }], "B");
    expect(expanded.body.length).toBeLessThan(MAX_OAI_BYTES);
    expect(() => legacyMultipartJson("/images/edits", expanded.body, expanded.contentType)).toThrow("request_too_large");
  }, 30000);

  it("accepts exactly 18 MiB of legacy JSON and rejects one more output byte", () => {
    const formFor = (pad: number, bytes: Uint8Array) => buildMultipart([field("pad", "x".repeat(pad)), { name: "image", bytes }], "B");
    const empty = formFor(0, new Uint8Array(0));
    const space = MAX_OAI_BYTES - legacyMultipartJson("/images/edits", empty.body, empty.contentType).length;
    const bytes = new Uint8Array(Math.floor(space / 4) * 3);
    const exact = formFor(space % 4, bytes);
    expect(legacyMultipartJson("/images/edits", exact.body, exact.contentType).length).toBe(MAX_OAI_BYTES);
    const over = formFor(space % 4 + 1, bytes);
    expect(() => legacyMultipartJson("/images/edits", over.body, over.contentType)).toThrow("request_too_large");
  }, 30000);
});
