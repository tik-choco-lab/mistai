// JSON reader for signed objects. JSON.parse accepts duplicate keys, drops all
// but the last one and rounds numbers, so two implementations could read the
// same bytes differently. This reader refuses such input. Rules and reasons:
// protocol/docs/data-contracts "canonical JSON" (test vectors: canonical-json.json).

export type StrictJsonReason = "utf8" | "bom" | "syntax" | "depth" | "duplicate-key" | "number" | "surrogate";

export class StrictJsonError extends Error {
  constructor(readonly reason: StrictJsonReason) { super(`invalid JSON: ${reason}`); this.name = "StrictJsonError"; }
}

const MAX_DEPTH = 128;
const fail = (reason: StrictJsonReason): never => { throw new StrictJsonError(reason); };

function wellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0xd800 || code > 0xdfff) continue;
    if (code > 0xdbff) return false;
    const low = text.charCodeAt(++i);
    if (!(low >= 0xdc00 && low <= 0xdfff)) return false;
  }
  return true;
}

/** Parses exactly one JSON value. Numbers must be safe integers; objects have no prototype. */
export function parseStrictJson(bytes: Uint8Array): unknown {
  let source = "";
  try { source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { fail("utf8"); }
  if (source.charCodeAt(0) === 0xfeff) fail("bom");
  let at = 0, depth = 0;
  const space = () => { while (at < source.length && " \t\n\r".includes(source[at])) at++; };
  const take = (char: string) => { space(); if (source[at] !== char) return false; at++; return true; };
  const string = (): string => {
    space();
    if (source[at] !== '"') fail("syntax");
    const start = at++;
    while (at < source.length) {
      const char = source[at++];
      if (char === "\\") at++;
      else if (char === '"') {
        let text = "";
        try { text = JSON.parse(source.slice(start, at)) as string; } catch { fail("syntax"); }
        return wellFormed(text) ? text : fail("surrogate");
      }
    }
    return fail("syntax");
  };
  const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  const value = (): unknown => {
    space();
    if (source[at] === '"') return string();
    if (take("{")) {
      if (++depth > MAX_DEPTH) fail("depth");
      const out = Object.create(null) as Record<string, unknown>;
      if (!take("}")) {
        do {
          const key = string();
          if (Object.hasOwn(out, key)) fail("duplicate-key");
          if (!take(":")) fail("syntax");
          out[key] = value();
        } while (take(","));
        if (!take("}")) fail("syntax");
      }
      depth--;
      return out;
    }
    if (take("[")) {
      if (++depth > MAX_DEPTH) fail("depth");
      const out: unknown[] = [];
      if (!take("]")) {
        do out.push(value()); while (take(","));
        if (!take("]")) fail("syntax");
      }
      depth--;
      return out;
    }
    for (const [literal, decoded] of [["true", true], ["false", false], ["null", null]] as const) {
      if (source.startsWith(literal, at)) { at += literal.length; return decoded; }
    }
    number.lastIndex = at;
    const token = number.exec(source)?.[0] ?? fail("syntax");
    if (!/^(?:0|-?[1-9][0-9]*)$/.test(token) || !Number.isSafeInteger(Number(token))) fail("number");
    at += token.length;
    return Number(token);
  };
  const result = value();
  space();
  if (at !== source.length) fail("syntax");
  return result;
}
