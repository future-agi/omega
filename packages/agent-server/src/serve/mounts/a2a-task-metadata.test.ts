import { describe, expect, it } from "vitest";
import { A2A_RUN_METADATA_KEY, a2aRunMetadata, taskMetadata } from "./a2a-task-metadata.js";

function accepted(value: unknown): Record<string, unknown> {
  const result = a2aRunMetadata(value);
  if (!result.ok) throw new Error(result.reason);
  if (result.metadata === undefined) throw new Error("Expected metadata");
  return result.metadata;
}
function refused(value: unknown): void {
  const result = a2aRunMetadata(value);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason).toMatch(/\S/);
}
// Depth counts containers, including the root object as level one.
function nested(depth: number): Record<string, unknown> {
  let value: Record<string, unknown> = { leaf: true };
  for (let level = 1; level < depth; level++) value = { next: value };
  return value;
}

describe("a2aRunMetadata", () => {
  it("round trips JSON values with a namespaced null-prototype deep copy", () => {
    const source = { label: "hello", count: 2.5, flag: false, empty: null,
      nested: { list: ["a", 0, true, null, { leaf: "ok" }] } };
    const run = accepted(source);
    expect(A2A_RUN_METADATA_KEY).toBe("a2aTask");
    expect(Object.keys(run)).toEqual(["a2aTask"]);
    expect(Object.getPrototypeOf(run)).toBeNull();
    const copy = run[A2A_RUN_METADATA_KEY] as typeof source;
    expect(copy).toEqual(source);
    expect(copy).not.toBe(source);
    expect(Object.getPrototypeOf(copy)).toBeNull();
    expect(Object.getPrototypeOf(copy.nested)).toBeNull();
    expect(copy.nested.list).not.toBe(source.nested.list);
    expect(Object.getPrototypeOf(copy.nested.list[4])).toBeNull();
    const task = taskMetadata(run) as typeof source;
    expect(task).toEqual(source);
    expect(task).not.toBe(copy);
    expect(task.nested).not.toBe(copy.nested);
    expect(task.nested.list).not.toBe(copy.nested.list);
    source.nested.list[0] = "changed";
    task.nested.list[0] = "changed again";
    expect(copy.nested.list[0]).toBe("a");
  });

  it("passes undefined through without adding a key", () => {
    expect(a2aRunMetadata(undefined)).toEqual({ ok: true, metadata: undefined });
  });
  it("accepts empty and null-prototype objects", () => {
    expect(taskMetadata(accepted({}))).toEqual({});
    const value = Object.assign(Object.create(null), { nested: Object.create(null) });
    expect(taskMetadata(accepted(value))).toEqual({ nested: {} });
  });
  it.each([
    ["null", null], ["string", "x"], ["number", 1], ["boolean", true],
    ["array", []], ["function", () => 1], ["symbol", Symbol("x")],
    ["bigint", 1n], ["date", new Date(0)], ["class", new (class Metadata {})()]
  ])("refuses non-object metadata: %s", (_name, value) => refused(value));
  it.each([
    ["function", () => 1], ["undefined", undefined], ["NaN", NaN],
    ["Infinity", Infinity], ["negative Infinity", -Infinity],
    ["bigint", 1n], ["symbol", Symbol("x")], ["date", new Date(0)]
  ])("refuses non-JSON values in objects and arrays: %s", (_name, value) => {
    refused({ nested: { value } });
    refused({ nested: [value] });
  });
  it("accepts eight container levels and refuses nine", () => {
    expect(taskMetadata(accepted(nested(8)))).toEqual(nested(8));
    refused(nested(9));
  });
  it("counts arrays toward the depth limit", () => {
    let value: unknown = null;
    for (let level = 0; level < 7; level++) value = [value];
    accepted({ value });
    refused({ value: [value] });
  });
  it("accepts 16384 serialized bytes and refuses 16385", () => {
    // JSON.stringify({ x: "" }) contributes eight bytes; the namespace is not counted.
    const exact = { x: "x".repeat(16376) };
    const over = { x: "x".repeat(16377) };
    expect(new TextEncoder().encode(JSON.stringify(exact)).length).toBe(16384);
    expect(new TextEncoder().encode(JSON.stringify(over)).length).toBe(16385);
    accepted(exact);
    refused(over);
  });
  it("measures UTF-8 bytes and JSON escapes rather than string length", () => {
    accepted({ x: "é".repeat(8188) });
    refused({ x: "é".repeat(8188) + "a" });
    accepted({ x: "\n".repeat(8188) });
    refused({ x: "\n".repeat(8188) + "a" });
  });
  it.each(["__proto__", "constructor", "prototype"])("refuses %s keys at every depth", (key) => {
    const value = JSON.parse(`{"${key}":{"polluted":true}}`);
    refused(value);
    refused({ nested: value });
    refused({ nested: [value] });
  });
  it("refuses per-object prototypes and their inherited keys", () => {
    const inherited = Object.assign(Object.create({ foreign: true }), { own: "ok" });
    refused(inherited);
    refused({ nested: inherited });
    refused({ nested: [inherited] });
    const array = [1];
    Object.setPrototypeOf(array, Object.create(Array.prototype));
    refused({ array });
  });
  it("refuses symbol and non-enumerable properties rather than silently dropping them", () => {
    refused({ [Symbol("hidden")]: 1 });
    refused({ nested: Object.defineProperty({}, "hidden", { value: 1 }) });
    refused({ array: Object.assign([1], { extra: 2 }) });
    refused({ array: Object.assign([1], { [Symbol("hidden")]: 2 }) });
  });
  it("refuses accessors without invoking them", () => {
    let reads = 0;
    const value = Object.defineProperty({}, "read", {
      enumerable: true, get() { reads++; throw new Error("Must not read"); }
    });
    refused(value);
    refused({ array: Object.defineProperty([1], "0", { get() { reads++; return 1; } }) });
    expect(reads).toBe(0);
  });
  it("refuses sparse arrays and cycles without throwing", () => {
    refused({ array: new Array(2) });
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    refused(cycle);
  });
  it("returns a refusal for an unreadable proxy", () => {
    const proxy = Proxy.revocable({}, {});
    proxy.revoke();
    refused(proxy.proxy);
  });
});

describe("taskMetadata", () => {
  it.each([undefined, null, false, 1, "x", [], {}, { unrelated: true }])(
    "omits missing or foreign metadata (%j)", (value) => expect(taskMetadata(value)).toBeUndefined()
  );
  it.each([null, undefined, [], "x", 1, false, () => 1, new Date(0)])(
    "omits a wrong-type namespaced value (%j)", (value) => {
      expect(taskMetadata({ [A2A_RUN_METADATA_KEY]: value })).toBeUndefined();
    }
  );
  it("reads only the own namespace and never exposes Studio metadata", () => {
    expect(taskMetadata(Object.create({ [A2A_RUN_METADATA_KEY]: { inherited: true } }))).toBeUndefined();
    const source = { a2aTask: { public: "ok" }, workflowResumes: { internal: true },
      threadState: { internal: true }, unrelated: { internal: true } };
    expect(taskMetadata(source)).toEqual({ public: "ok" });
    expect(taskMetadata(source)).not.toBe(source.a2aTask);
  });
  it("ignores unreadable foreign fields without reading them", () => {
    const source = { a2aTask: { public: "ok" } };
    Object.defineProperty(source, "foreign", { get() { throw new Error("Do not read"); } });
    expect(taskMetadata(source)).toEqual({ public: "ok" });
  });
  it("never throws for malformed stored values, accessors, or revoked proxies", () => {
    const accessor = Object.defineProperty({}, A2A_RUN_METADATA_KEY, {
      get() { throw new Error("Do not read"); }
    });
    expect(taskMetadata(accessor)).toBeUndefined();
    const proxy = Proxy.revocable({}, {});
    proxy.revoke();
    expect(taskMetadata(proxy.proxy)).toBeUndefined();
    for (const value of [nested(9), { x: NaN }, { x: "x".repeat(16377) },
      JSON.parse('{"nested":{"constructor":1}}'), Object.create({ inherited: true })]) {
      expect(taskMetadata({ [A2A_RUN_METADATA_KEY]: value })).toBeUndefined();
    }
  });
});
