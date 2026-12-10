// The state diff: hand-built cases, the shape a real router step has (step 2 adds nodes.route and its step
// record), pointer escaping, and the round trip: applying the patch to the earlier state gives the later one.
import { describe, expect, it } from "vitest";
import { diffJson, jsonEqual, readablePath, toJsonPatch, type Json, type JsonPatchOperation } from "./json-patch.js";

/** An RFC 6902 applier written for this test only (add, remove, replace), so the round trip checks the diff. */
function apply(document: Json, patch: readonly JsonPatchOperation[]): Json {
  let root = structuredClone(document) as Json;
  for (const operation of patch) {
    const tokens = operation.path === "" ? [] : operation.path.slice(1).split("/").map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
    if (tokens.length === 0) { root = operation.op === "remove" ? null : structuredClone(operation.value) as Json; continue; }
    let parent = root as Record<string, Json> | Json[];
    for (const token of tokens.slice(0, -1)) parent = (parent as Record<string, Json>)[token] as Record<string, Json> | Json[];
    const last = tokens.at(-1)!;
    if (Array.isArray(parent)) {
      const index = last === "-" ? parent.length : Number(last);
      if (operation.op === "add") parent.splice(index, 0, structuredClone(operation.value) as Json);
      else if (operation.op === "remove") parent.splice(index, 1);
      else parent[index] = structuredClone(operation.value) as Json;
    } else if (operation.op === "remove") delete parent[last];
    else parent[last] = structuredClone(operation.value) as Json;
  }
  return root;
}

const roundTrip = (before: Json, after: Json) => {
  const patch = toJsonPatch(diffJson(before, after));
  expect(jsonEqual(apply(before, patch), after), JSON.stringify(patch)).toBe(true);
  return patch;
};

describe("the state diff (RFC 6902)", () => {
  it("adds a node's output and its step record at step 2, and nothing else", () => {
    const step1 = { input: { question: "q" }, nodes: { input: { question: "q" } }, steps: [{ nodeId: "input", status: "succeeded" }] };
    const route = { content: '{"route":"fast"}', toolResults: [] };
    const step2 = { ...step1, nodes: { ...step1.nodes, route }, steps: [...step1.steps, { nodeId: "route", status: "succeeded" }] };
    expect(roundTrip(step1, step2)).toEqual([
      { op: "add", path: "/nodes/route", value: route },
      { op: "add", path: "/steps/1", value: { nodeId: "route", status: "succeeded" } }
    ]);
  });

  it("removes and replaces, keeps what each path was, and orders array removals from the end", () => {
    const changes = diffJson({ a: 1, b: { c: [1, 2, 3] }, gone: true }, { a: 2, b: { c: [1] } });
    expect(changes).toEqual([
      { op: "remove", path: "/gone", before: true },
      { op: "replace", path: "/a", before: 1, after: 2 },
      { op: "remove", path: "/b/c/2", before: 3 },
      { op: "remove", path: "/b/c/1", before: 2 }
    ]);
    roundTrip({ a: 1, b: { c: [1, 2, 3] }, gone: true }, { a: 2, b: { c: [1] } });
    roundTrip([1, { x: 1 }], [1, { x: 2, y: [] }, "z"]);
    roundTrip({ t: [1] }, { t: { 0: 1 } });
    expect(diffJson({ same: [1, { a: null }] }, { same: [1, { a: null }] })).toEqual([]);
    expect(roundTrip("text", 5)).toEqual([{ op: "replace", path: "", value: 5 }]);
  });

  it("escapes ~ and / in keys and reads paths as people do", () => {
    expect(roundTrip({}, { "a/b": 1, "c~d": 2 })).toEqual([{ op: "add", path: "/a~1b", value: 1 }, { op: "add", path: "/c~0d", value: 2 }]);
    expect(readablePath("/nodes/route")).toBe("nodes.route");
    expect(readablePath("/steps/1/output")).toBe("steps[1].output");
    expect(readablePath("/a~1b")).toBe("a/b");
    expect(readablePath("")).toBe("(the whole state)");
  });
});
