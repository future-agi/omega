import { afterEach, describe, expect, it } from "vitest";
import { regExpMatchAll, regExpTester } from "./own-fields.js";

// regExpTester and regExpMatchAll (RL 1904/1906): a per-character `pattern.test` on one copy made at load, and
// `[...value.matchAll(pattern)]` through the `exec` captured when own-fields.ts loaded, for the redaction scans that called
// `pattern.test(char)` and iterated `text.matchAll(pattern)`. Each own-fields.ts copy is byte-identical
// (scripts/check-no-proto-reads.test.mjs), so this one test covers the helpers every copy defines.

/** Each match as `[index, ...groups]`, so two match lists compare by value. */
function spread(matches: readonly RegExpExecArray[]): unknown[][] {
  return matches.map((match) => [match.index, ...match]);
}

const saved = new Map<PropertyKey, PropertyDescriptor | undefined>();
function replaceOnRegExpPrototype(key: PropertyKey, descriptor: PropertyDescriptor): void {
  if (!saved.has(key)) saved.set(key, Object.getOwnPropertyDescriptor(RegExp.prototype, key));
  Object.defineProperty(RegExp.prototype, key, { configurable: true, ...descriptor });
}
function restore(): void {
  for (const [key, descriptor] of saved) {
    if (descriptor === undefined) Reflect.deleteProperty(RegExp.prototype, key);
    else Object.defineProperty(RegExp.prototype, key, descriptor);
  }
  saved.clear();
}
// Each case collects its answers while RegExp.prototype is replaced, restores it, then asserts: the test runner's own
// code calls these methods too.
function whileReplaced<T>(replace: () => void, run: () => T): T {
  try {
    replace();
    return run();
  } finally {
    restore();
  }
}
afterEach(() => restore());

describe("regExpTester", () => {
  it("answers as pattern.test does on a clean RegExp.prototype, call after call", () => {
    const cases: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
      [/[a-z0-9+.-]/i, ["a", "Z", "7", "+", ".", "-", "/", "@", " ", "\u0131", "\u017F"]],
      [/\s/, [" ", "\t", "\n", "\u00A0", "\u2028", "\uFEFF", "\u3000", "x", ""]],
      [/^[a-z]+$/u, ["abc", "ab1", ""]]
    ];
    for (const [pattern, values] of cases) {
      const test = regExpTester(pattern);
      for (const value of [...values, ...values]) expect(test(value)).toBe(pattern.test(value));
    }
  });

  it("throws for a pattern with the g or y flag, whose test moves lastIndex", () => {
    expect(() => regExpTester(/a/g)).toThrow(TypeError);
    expect(() => regExpTester(/a/y)).toThrow(TypeError);
  });

  it("is not answered by a replaced test, exec or flag getter, and leaves the pattern alone", () => {
    const pattern = /[a-z]/i;
    const test = regExpTester(pattern);
    const answers = whileReplaced(() => {
      replaceOnRegExpPrototype("test", { value: () => false, writable: true });
      replaceOnRegExpPrototype("exec", { value: () => null, writable: true });
      replaceOnRegExpPrototype("ignoreCase", { get: () => false });
    }, () => [pattern.test("Q"), test("Q"), test("q"), test("1")]);
    expect(answers).toEqual([false, true, true, false]);
    expect(pattern.lastIndex).toBe(0);
  });
});

describe("regExpMatchAll", () => {
  it("answers as String.prototype.matchAll does on a clean RegExp.prototype", () => {
    const cases: ReadonlyArray<readonly [string, RegExp]> = [
      ["a1b22c333", /\d+/g],
      ["key=one key=two", /(\w+)=(\w+)/g],
      ["AbAB", /ab/gi],
      ["abc", /(?:)/g], // an empty match moves one code unit on
      ["a\u{1F600}b", /(?:)/gu], // ...a whole code point under `u`
      ["a\u{1F600}b", /(?:)/g], // ...and without `u`, half a surrogate pair
      ["", /x*/g],
      ["none here", /\d/g]
    ];
    for (const [value, pattern] of cases) {
      const ours = new RegExp(pattern.source, pattern.flags);
      expect(spread(regExpMatchAll(value, ours))).toEqual(spread([...value.matchAll(pattern)]));
    }
  });

  it("starts at the pattern's lastIndex and leaves it as it was", () => {
    const ours = /a/g;
    const theirs = /a/g;
    ours.lastIndex = 2;
    theirs.lastIndex = 2;
    expect(spread(regExpMatchAll("aaaa", ours))).toEqual(spread([..."aaaa".matchAll(theirs)]));
    expect(ours.lastIndex).toBe(2);
    expect(theirs.lastIndex).toBe(2);
  });

  it("throws for a pattern without the g flag, as matchAll does", () => {
    expect(() => "a".matchAll(/a/)).toThrow(TypeError);
    expect(() => regExpMatchAll("a", /a/)).toThrow(TypeError);
  });

  it("is not answered by a replaced Symbol.matchAll, exec, species constructor or flag getter", () => {
    const SECRET = /sk_live_[A-Za-z0-9]+/gu;
    const text = "a sk_live_AB1 b sk_live_CD2";
    const found = (matches: readonly RegExpExecArray[]) => matches.map((match) => match[0]);
    const expected = ["sk_live_AB1", "sk_live_CD2"];
    const builtIn = () => {
      try {
        return found([...text.matchAll(SECRET)]);
      } catch (error) {
        return error instanceof TypeError ? "TypeError" : error;
      }
    };
    const matchAll = whileReplaced(() => replaceOnRegExpPrototype(Symbol.matchAll, { value: function* forged() {}, writable: true }),
      () => [builtIn(), found(regExpMatchAll(text, SECRET))]);
    expect(matchAll).toEqual([[], expected]);
    const exec = whileReplaced(() => replaceOnRegExpPrototype("exec", { value: () => null, writable: true }),
      () => [builtIn(), found(regExpMatchAll(text, SECRET))]);
    expect(exec).toEqual([[], expected]);
    const species = whileReplaced(() => replaceOnRegExpPrototype("constructor", {
      value: { [Symbol.species]: function Forged() { return /(?!)/g; } },
      writable: true
    }), () => [builtIn(), found(regExpMatchAll(text, SECRET))]);
    expect(species).toEqual([[], expected]);
    const flags = whileReplaced(() => {
      replaceOnRegExpPrototype("flags", { get: () => "u" });
      replaceOnRegExpPrototype("global", { get: () => false });
    }, () => [builtIn(), found(regExpMatchAll(text, SECRET))]);
    expect(flags).toEqual(["TypeError", expected]);
  });
});
