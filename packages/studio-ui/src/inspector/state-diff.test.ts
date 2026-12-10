import { describe, expect, it } from "vitest";
import { diffState } from "./state-diff.js";

describe("checkpoint state differences", () => {
  it("reports added, removed and changed top-level keys without unchanged keys", () => {
    expect(diffState({ removed: null, changed: 1, same: false }, { added: null, changed: 2, same: false })).toEqual([
      { key: "removed", kind: "Removed", before: null, after: undefined },
      { key: "changed", kind: "Changed", before: 1, after: 2 },
      { key: "added", kind: "Added", before: undefined, after: null }
    ]);
  });

  it("keeps nested values whole rather than producing a deep merge view", () => {
    const before = { nested: { answer: { count: 1 }, tags: ["one"] } };
    const after = { nested: { answer: { count: 2 }, tags: ["one"] } };
    expect(diffState(before, after)).toEqual([
      { key: "nested", kind: "Changed", before: before.nested, after: after.nested }
    ]);
  });

  it("compares arrays by length and index and reports only their top-level key", () => {
    for (const after of [[1, 2, 3], [2, 1], [1, 3]]) {
      expect(diffState({ items: [1, 2] }, { items: after })).toEqual([
        { key: "items", kind: "Changed", before: [1, 2], after }
      ]);
    }
    expect(diffState({ items: [{ a: 1 }] }, { items: [{ a: 1 }] })).toEqual([]);
    expect(diffState({ items: [{ a: 1 }] }, { items: [{ a: 2 }] })).toHaveLength(1);
    expect(diffState({ items: [1] }, { items: { "0": 1 } })).toHaveLength(1);
  });

  it("treats equal JSON states as unchanged regardless of object key order", () => {
    expect(diffState({}, {})).toEqual([]);
    expect(diffState({ nested: { a: 1, b: [null, false] } }, { nested: { b: [null, false], a: 1 } })).toEqual([]);
    expect(diffState({ value: null }, { value: false })).toHaveLength(1);
  });

  it("does not invent an empty baseline for the first checkpoint", () => {
    expect(diffState(undefined, { answer: 42 })).toBeUndefined();
  });

  it("compares own keys including prototype names without inheriting values", () => {
    expect(diffState({}, JSON.parse('{"__proto__":{"safe":true},"constructor":null}'))).toEqual([
      { key: "__proto__", kind: "Added", before: undefined, after: { safe: true } },
      { key: "constructor", kind: "Added", before: undefined, after: null }
    ]);
    expect(diffState({ toString: "old" }, {})).toEqual([
      { key: "toString", kind: "Removed", before: "old", after: undefined }
    ]);
  });
});
