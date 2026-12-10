import { expect, it } from "vitest";
import * as protocol from "./index.js";
import { STUDIO_OPENAPI_MODULES } from "./conformance/openapi-modules.js";

function parse(value: unknown): unknown {
  const parser = (protocol as unknown as Record<string, unknown>)["parseStudioThreadPrune"];
  expect(parser, "public prune parser").toBeTypeOf("function");
  return (parser as (value: unknown) => unknown)(value);
}
it("defaults to delete and accepts 1000 distinct ids without changing their order", () => {
  expect(parse({ threadIds: ["b", "a"] })).toEqual({ threadIds: ["b", "a"], strategy: "delete" });
  expect(parse({ threadIds: Array.from({ length: 1000 }, (_, i) => String(i)), strategy: "delete" })).toBeDefined();
});
it("accepts keep_latest", () => {
  expect(parse({ threadIds: ["b", "a"], strategy: "keep_latest" })).toEqual({ threadIds: ["b", "a"], strategy: "keep_latest" });
});
it.each([
  [null, undefined], [{}, "threadIds"], [{ threadIds: [] }, "threadIds"],
  [{ threadIds: ["private-id", "private-id"] }, "threadIds"], [{ threadIds: [1] }, "threadIds"],
  [{ threadIds: ["\ud800"] }, "threadIds"], [{ threadIds: [""] }, "threadIds"], [{ threadIds: Array.from({ length: 1001 }, (_, i) => String(i)) }, "threadIds"],
  [{ threadIds: ["private-id"], strategy: "keep_oldest" }, "strategy"],
  [{ threadIds: ["private-id"], strategy: null }, "strategy"],
  [{ threadIds: ["private-id"], strategy: "other" }, "strategy"],
  [{ threadIds: ["private-id"], extra: true }, undefined],
  [Object.create({ threadIds: ["private-id"] }), "threadIds"]
])("rejects malformed prune request %# without echoing ids", (value, field) => {
  // An absent implementation is a missing-behavior assertion, not an import failure.
  expect((protocol as unknown as Record<string, unknown>)["parseStudioThreadPrune"]).toBeTypeOf("function");
  try { parse(value); throw new Error("accepted malformed request"); }
  catch (error) {
    expect(error).toMatchObject({ code: "invalid_request", status: 400, ...(field === undefined ? {} : { details: { field } }) });
    expect(String(error)).not.toContain("private-id");
  }
});
it("registers prune last after run evaluations with the Threads tag", () => {
  const module = STUDIO_OPENAPI_MODULES.at(-1)!;
  expect(module).toMatchObject({ name: "thread-prune", place: "after-meta" });
  expect(module.operations).toContainEqual(expect.objectContaining({ operationId: "pruneThreads", method: "post", path: "/studio/v1/threads/prune", tag: "Threads" }));
});
it("the schema accepts the field and the new skip code", () => {
  const schemas = STUDIO_OPENAPI_MODULES.at(-1)!.schemas as Record<string, any>;
  expect(schemas.StudioThreadPruneRequest.properties.updatedBefore).toMatchObject({ type: "string" });
  expect(schemas.StudioThreadPruneResult.properties.skipped.items.properties.code.enum).toEqual(["thread_not_found", "thread_busy", "thread_changed", "checkpoint_not_prunable"]);
  expect(parse({ threadIds: ["a"], updatedBefore: "2026-11-19T12:00:00.000Z" })).toEqual({ threadIds: ["a"], strategy: "delete", updatedBefore: "2026-11-19T12:00:00.000Z" });
  expect(parse({ threadIds: ["a"] })).toEqual({ threadIds: ["a"], strategy: "delete" });
});
it.each([[1], [null], ["yesterday"], ["2026-11-19"], [""]])("rejects updatedBefore %j with details.field updatedBefore", (value) => {
  try { parse({ threadIds: ["a"], updatedBefore: value }); throw new Error("accepted malformed request"); }
  catch (error) { expect(error).toMatchObject({ code: "invalid_request", status: 400, details: { field: "updatedBefore" } }); }
});
