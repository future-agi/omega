import { describe, expect, it } from "vitest";
import { redactSecretsInText } from "@omega/core";
import { stringifyRedacted } from "./known-secret-values.js";

// Synthetic text, deliberately not a usable key.
const body = "FAKE0000AbCd1234EfGh5678IjKl9012MnOp3456QrSt7890UvWx0000Yz+/1234";
const echo = body.slice(16, 40);
const pem = (value = body): string => `-----BEGIN PRIVATE KEY-----\n${value}\n-----END PRIVATE KEY-----`;
const marker = "[redacted private key]";

function baseStringify(value: unknown, values: readonly string[] = [], space?: number): string {
  return JSON.stringify(value, (_key, item: unknown) => typeof item === "string" ? redactSecretsInText(item, { values }) : item, space);
}

describe("CLI structured private-key echoes are swept after per-string redaction (B3)", () => {
  it("masks another field, array item and member name, also in indented JSON", () => {
    for (const value of [
      { note: pem(), log: echo },
      [pem(), { items: [echo] }],
      { note: pem(), [`line ${echo}`]: "failed" },
      { [pem()]: "failed", log: echo }
    ]) {
      for (const space of [undefined, 2]) {
        // BASE processes strings separately and never obtains the first string's windows for its siblings.
        expect(baseStringify(value, [], space)).toContain(echo);
        const out = stringifyRedacted(value, [], space);
        expect(out).not.toContain(echo);
        expect(out).toContain(marker);
        expect(() => JSON.parse(out)).not.toThrow();
      }
    }
  });

  it("collects before a known value erases the source block", () => {
    const value = { note: pem(), log: echo };
    expect(baseStringify(value, [pem()])).toContain(echo);
    expect(JSON.parse(stringifyRedacted(value, [pem()]))).toEqual({ note: "[redacted]", log: marker });
  });

  it("never feeds a new marker back into password, bearer, URL or known-value rules", () => {
    const tail = "Tail9FAKE0000";
    const token = `${echo}${tail}`;
    for (const [log, values] of [
      [`retry password=${token} done`, []],
      [`Authorization: Bearer ${token} done`, []],
      [`https://alice:${echo}@example.com`, []],
      [`retry ${token} done`, [token]]
    ] as const) {
      const value = { note: pem(), log };
      const out = stringifyRedacted(value, values);
      expect(out).toBe(baseStringify(value, values));
      expect(out).not.toContain(tail);
      expect(out).not.toContain("alice");
    }
  });

  it("expands matches to complete JSON escapes instead of splitting them", () => {
    for (const [sourceBody, log] of [
      ["FAKEn7654321ZZZZ0000", "\n7654321 tail"],
      ["FAKEu001bXYZ00000000", "\u001bXYZ tail"],
      ["FAKEabcd123\\ZZZZ0000", "abcd123\n tail"],
      ["FAKEabcd123\\ZZZZ0000", "abcd123\" tail"]
    ]) {
      const out = stringifyRedacted({ note: pem(sourceBody), log }, []);
      expect(() => JSON.parse(out)).not.toThrow();
      expect(JSON.parse(out).log).toBe(`${marker} tail`);
    }
  });

  it("preserves syntax and unrelated escaping around values and member-name echoes", () => {
    const value = { note: pem(), [`\"${echo}\\\n\u0001`]: `\"${echo}\\\r\n\u0001`, count: 7, empty: null };
    const parsed = JSON.parse(stringifyRedacted(value, [], 2));
    expect(parsed[`${marker.slice(0, -1)} 1]`]).toBe(`\"${marker}\\\r\n\u0001`); // r2/r3: a covered member name is replaced WHOLE by a numbered name (review FW111C-SEC-05/OPS-05)
    expect(Object.keys(parsed)).toHaveLength(4);
    expect(parsed.count).toBe(7);
    expect(parsed.empty).toBeNull();
  });

  it("uses one serialization traversal, including getters and toJSON", () => {
    let reads = 0;
    let calls = 0;
    const value = {
      get note() { reads += 1; return pem(); },
      log: { toJSON() { calls += 1; return echo; } }
    };
    expect(stringifyRedacted(value, [])).not.toContain(echo);
    expect(reads).toBe(1);
    expect(calls).toBe(1);
  });

  it("keeps no-key values, formatting, undefined and JSON errors as before", () => {
    for (const value of [undefined, null, 42, "plain", { note: "quoted \" text", absent: undefined }, [undefined, "a"]]) {
      expect(stringifyRedacted(value, [], 2)).toBe(baseStringify(value, [], 2));
    }
    const circular: { self?: unknown } = {};
    circular.self = circular;
    expect(() => stringifyRedacted(circular, [])).toThrow(TypeError);
    expect(() => stringifyRedacted(1n, [])).toThrow(TypeError);
  });
});

describe("fw111c r2 (lens FW111C-SEC-01..03, OPS-1..3): bounds before escaping, no cross-original bodies, member names keep their members", () => {
  it("an echo inside the original body's bound is masked even when JSON escaping makes the body longer than the bound", () => {
    const note = `-----BEGIN PRIVATE KEY-----${"\n".repeat(8192)}AbCd5678\n-----END PRIVATE KEY-----`;
    const out = stringifyRedacted({ note, log: "AbCd5678" }, []);
    expect(out).not.toContain("AbCd5678");
    expect(JSON.parse(out).log).toBe(marker);
  });

  it("a BEGIN line with no body, or a BEGIN and an END in different originals, invents no body: the record is unchanged", () => {
    for (const value of [["-----BEGIN PRIVATE KEY-----", "hello"], { note: "-----BEGIN PRIVATE KEY-----", status: "completed" }, { a: "-----BEGIN PRIVATE KEY-----", b: "ABCDEFGHIJKL", c: "-----END PRIVATE KEY-----" }]) {
      for (const space of [undefined, 2]) expect(stringifyRedacted(value, [], space)).toBe(baseStringify(value, [], space));
    }
  });

  it("member names that hold a body are replaced whole by distinct names: every member survives a round trip", () => {
    const value = { note: pem("AbCd1234EfGh5678"), AbCd1234: 1, EfGh5678: 2, [marker]: 3, "[redacted private key 1]": 4 };
    const out = stringifyRedacted(value, []);
    expect(out).not.toContain("AbCd1234");
    expect(out).not.toContain("EfGh5678");
    const parsed = JSON.parse(out) as Record<string, unknown>;
    expect(Object.keys(parsed)).toHaveLength(5);
    expect(Object.values(parsed).sort()).toEqual([1, 2, 3, 4, marker].sort());
  });

  it("a body echo outside any string (a number) masks the whole document, never writing it", () => {
    const out = stringifyRedacted({ note: pem("12345678ABCDEFGH"), n: 12345678 }, []);
    expect(out).toBe(JSON.stringify(marker));
  });

  it("with RegExp.prototype exec, test and Symbol.replace replaced, the echo is still masked (captured methods)", () => {
    const value = { note: pem(), log: `seen ${echo}` };
    const expected = stringifyRedacted(value, []);
    const proto = RegExp.prototype as unknown as Record<PropertyKey, unknown>;
    const saved = { exec: proto.exec, test: proto.test, replace: proto[Symbol.replace] };
    let poisoned = "";
    proto.exec = () => null;
    proto.test = () => false;
    proto[Symbol.replace] = function replace(this: RegExp, input: string): string { return input; };
    try {
      poisoned = stringifyRedacted(value, []);
    } finally {
      proto.exec = saved.exec;
      proto.test = saved.test;
      proto[Symbol.replace] = saved.replace;
    }
    expect(poisoned).toBe(expected);
    expect(poisoned).not.toContain(echo);
  });

  it("r3: a raw body window (with its line feed) in pretty-printed output outside a string masks the whole document", () => {
    const out = stringifyRedacted({ note: "-----BEGIN PRIVATE KEY-----\n1234567\n-----END PRIVATE KEY-----", n: 1234567 }, [], 2);
    expect(out).toBe(JSON.stringify(marker));
  });

  it("r3: a body that holds the marker's own letters is never written back through a marker", () => {
    const k = "-----BEGIN PRIVATE KEY-----\nQUJDredactedRA==\n-----END PRIVATE KEY-----";
    const out = stringifyRedacted({ [k]: 1, redacted: 2, log: "redacted", note: pem() }, []);
    const bodyRun = "QUJDredactedRA==";
    for (let at = 0; at + 8 <= bodyRun.length; at += 1) expect(out).not.toContain(bodyRun.slice(at, at + 8));
    const parsed = JSON.parse(out) as Record<string, unknown>;
    expect(Object.keys(parsed)).toHaveLength(4);
  });
});
