import { describe, expect, it } from "vitest";
import { canonicalJson, sha256 } from "../../src/api/canonical.js";

describe("canonicalJson", () => {
  it("sorts object keys at every level and keeps array order", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}');
    expect(canonicalJson([2, 1])).not.toBe(canonicalJson([1, 2]));
  });

  it("gives the same hash whatever order the keys were built in, like a jsonb round trip", () => {
    const a = { total: 3400, lines: [{ sku: "shirt", net: 2667 }], trace: { applied: [], version: 1 } };
    const b = JSON.parse('{"trace":{"version":1,"applied":[]},"lines":[{"net":2667,"sku":"shirt"}],"total":3400}');
    expect(sha256(b)).toBe(sha256(a));
    expect(sha256({ ...a, total: 3401 })).not.toBe(sha256(a));
  });

  it("drops undefined members the way JSON.stringify does", () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
    expect(canonicalJson({ at: new Date(0) })).toBe('{"at":"1970-01-01T00:00:00.000Z"}');
  });
});
