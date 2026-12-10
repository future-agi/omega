/**
 * The chaining report's content comparison reads own data only (check:no-proto-reads json-key, train cc4d10fc):
 * a callable Object.prototype.toJSON, an own toJSON or an accessor never changes what counts as identical content.
 */

import { afterEach, describe, expect, it } from "vitest";

import { consolidationChainingReport } from "./consolidation-chaining.js";

const member = (id: string, content: unknown) => ({ id, content });
const minCos = (a: unknown, b: unknown) =>
  consolidationChainingReport([{ members: [member("x", a), member("y", b)] }], new Map(), 0.86).clusters[0]!.minPairwiseCosine;

afterEach(() => {
  delete (Object.prototype as { toJSON?: unknown }).toJSON;
});

describe("the chaining report compares content from own data only", () => {
  it("a polluted Object.prototype.toJSON does not make different content identical", () => {
    Object.defineProperty(Object.prototype, "toJSON", { value: () => "same", configurable: true, writable: true });
    expect(minCos({ text: "A", n: 1 }, { text: "B", n: 2 })).toBe(0);
  });
  it("a polluted Object.prototype.toJSON does not make identical content different", () => {
    let calls = 0;
    Object.defineProperty(Object.prototype, "toJSON", { value: () => `call ${(calls += 1)}`, configurable: true, writable: true });
    expect(minCos({ text: "same", data: { a: 1 } }, { data: { a: 1 }, text: "same" })).toBe(1);
    expect(calls).toBe(0);
  });
  it("an own toJSON is never called", () => {
    let calls = 0;
    const withToJson = (text: string) => ({ text, toJSON: () => { calls += 1; return "same"; } });
    expect(minCos(withToJson("A"), withToJson("B"))).toBe(0);
    expect(calls).toBe(0);
  });
  it("an accessor is never run", () => {
    let reads = 0;
    const withGetter = (text: string) => Object.defineProperty({ text }, "hidden", { enumerable: true, get: () => { reads += 1; return "x"; } });
    expect(minCos(withGetter("same"), withGetter("same"))).toBe(1);
    expect(reads).toBe(0);
  });
  it("key order still does not matter, and arrays keep their order", () => {
    expect(minCos({ a: 1, b: { c: 2, d: [1, 2] } }, { b: { d: [1, 2], c: 2 }, a: 1 })).toBe(1);
    expect(minCos({ list: [1, 2] }, { list: [2, 1] })).toBe(0);
  });
});
