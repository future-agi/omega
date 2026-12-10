import { describe, expect, it } from "vitest";
import { diffFields } from "./field-diff.js";

const paths = (changes: ReturnType<typeof diffFields>, kind: string) => changes.filter((change) => change.kind === kind).map((change) => change.path);

describe("diffFields", () => {
  it("names the nested path that changed and keeps the rest as unchanged", () => {
    const changes = diffFields({ a: { b: 1, c: 2 }, list: [1, 2], name: "x" }, { a: { b: 1, c: 3 }, list: [1, 2, 3], name: "x" });
    expect(paths(changes, "Changed")).toEqual(["a.c"]);
    expect(paths(changes, "Added")).toEqual(["list[2]"]);
    expect(paths(changes, "Unchanged")).toEqual(["a.b", "list[0]", "list[1]", "name"]);
  });

  it("reports a removed field with its old value and an added field with its new one", () => {
    const changes = diffFields({ gone: { deep: true }, kept: 1 }, { fresh: [1], kept: 1 });
    expect(changes.find((change) => change.path === "gone")).toMatchObject({ kind: "Removed", before: { deep: true }, after: undefined });
    expect(changes.find((change) => change.path === "fresh")).toMatchObject({ kind: "Added", before: undefined, after: [1] });
  });

  it("does not care about key order", () => {
    expect(paths(diffFields({ a: 1, b: { x: 1, y: 2 } }, { b: { y: 2, x: 1 }, a: 1 }), "Changed")).toEqual([]);
  });

  it("compares a value that changed kind as one change at that path", () => {
    const changes = diffFields({ a: { x: 1 }, b: [1] }, { a: "text", b: { 0: 1 } });
    expect(paths(changes, "Changed")).toEqual(["a", "b"]);
  });

  it("reads own properties only, so a key named like a prototype member is an ordinary field", () => {
    const before = JSON.parse('{"__proto__": 1, "constructor": 1}') as unknown;
    const after = JSON.parse('{"__proto__": 2, "constructor": 1}') as unknown;
    const changes = diffFields(before, after);
    expect(paths(changes, "Changed")).toEqual(["__proto__"]);
    expect(paths(changes, "Unchanged")).toEqual(["constructor"]);
  });

  it("treats two scalars, and an empty object or list, as one field", () => {
    expect(diffFields("a", "b")).toEqual([{ path: "", kind: "Changed", before: "a", after: "b" }]);
    expect(diffFields({ empty: {}, none: [] }, { empty: {}, none: [] }).map((change) => [change.path, change.kind])).toEqual([["empty", "Unchanged"], ["none", "Unchanged"]]);
  });

  it("keeps null apart from a missing field", () => {
    expect(diffFields({ a: null }, {}).map((change) => change.kind)).toEqual(["Removed"]);
    expect(diffFields({}, { a: null }).map((change) => change.kind)).toEqual(["Added"]);
    expect(diffFields({ a: null }, { a: null }).map((change) => change.kind)).toEqual(["Unchanged"]);
  });

  it("reads an edited input as changed, not unchanged", () => {
    const changes = diffFields({ input: "What is two plus two?", nodes: {} }, { input: "What is three plus three?", nodes: {} });
    expect(changes.find((change) => change.path === "input")).toMatchObject({ kind: "Changed", before: "What is two plus two?", after: "What is three plus three?" });
  });
});
