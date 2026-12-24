import { afterEach, describe, expect, it, vi } from "vitest";
import { stableStringify } from "../identity/stableStringify.js";

const keysOf = (json: string) => Object.keys(JSON.parse(json) as object);
const objectWith = (keys: string[]) => Object.fromEntries(keys.map((key) => [key, 1]));

// Field sets signed (or MAC'd) with stableStringify: this package's own
// structures, and tc-news / tc-lingo, which sign through this package.
const SIGNED_KEYS: Record<string, string[]> = {
  delegation: ["v", "root", "leaf", "iat", "exp"],
  "pairing request": ["v", "type", "leaf", "nonce", "app"],
  "pairing response": ["v", "type", "nonce", "delegation"],
  "pairing error": ["v", "type", "nonce", "code", "message"],
  "delegation with sig": ["v", "root", "leaf", "iat", "exp", "sig"],
  "tc-news:article": ["type", "id", "fromId", "fromName", "timestamp", "cid", "fromApp", "delegation"],
  "tc-news:translation": ["type", "id", "articleId", "lang", "fromId", "fromName", "timestamp", "cid", "fromApp", "delegation"],
  "tc-news:program-translation": ["type", "id", "programId", "lang", "fromId", "fromName", "timestamp", "cid", "fromApp", "delegation"],
  "tc-news:reaction": ["type", "id", "targetId", "targetType", "kind", "fromId", "fromName", "timestamp", "fromApp", "delegation"],
  "tc-news:feed-share": ["type", "id", "url", "label", "fromId", "fromName", "timestamp", "fromApp", "delegation"],
  "tc-lingo transcript": ["domain", "sender", "recipient", "delegation"],
  "tc-lingo peer": ["leaf", "nonce", "ephPub"],
};

describe("stableStringify key order", () => {
  afterEach(() => vi.restoreAllMocks());

  it("does not depend on the runtime locale", () => {
    const compare = String.prototype.localeCompare;
    vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (this: string, other: string) {
      return compare.call(this, other, "cs");
    });
    // Czech collation sorts "ch" after "h", so "channel" would move after "cid".
    expect("channel".localeCompare("cid")).toBeGreaterThan(0);
    expect(stableStringify({ cid: 1, channel: { cid: 1, channel: 2 } })).toBe('{"channel":{"channel":2,"cid":1},"cid":1}');
  });

  it("orders keys by UTF-16 code unit", () => {
    const keys = ["\ue000", "😀", "é", "a", "_", "Z", "A", "2", "10", "updated_at", "updatedAt"];
    expect(stableStringify(objectWith(keys))).toBe(
      '{"10":1,"2":1,"A":1,"Z":1,"_":1,"a":1,"updatedAt":1,"updated_at":1,"é":1,"😀":1,"\ue000":1}',
    );
  });

  // Peers on earlier releases sort with localeCompare. Their signatures stay
  // valid as long as the signed field names sort the same way in both.
  it.each(Object.entries(SIGNED_KEYS))("keeps the previous signing order for %s", (_name, keys) => {
    for (const locale of ["en", "ja", "zh"]) {
      expect(keysOf(stableStringify(objectWith(keys)))).toEqual([...keys].sort((a, b) => a.localeCompare(b, locale)));
    }
  });
});
