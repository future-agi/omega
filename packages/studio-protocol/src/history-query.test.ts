import { describe, expect, it } from "vitest";
import { StudioProtocolError } from "./errors.js";
import { parseStudioThreadHistoryQuery } from "./history-query.js";

const parse = (query: string) => parseStudioThreadHistoryQuery(new URLSearchParams(query));
function refusal(query: string): StudioProtocolError {
  try { parse(query); } catch (error) { if (error instanceof StudioProtocolError) return error; throw error; }
  throw new Error(`expected ${query} to be refused`);
}

describe("parseStudioThreadHistoryQuery", () => {
  it("defaults to a 20-item page with no cursor, selector or filter", () => {
    expect(parse("")).toEqual({ limit: 20 });
  });

  it("reads limit, before, metadata and checkpoint", () => {
    expect(parse("limit=5&before=cp%2F1")).toEqual({ limit: 5, before: "cp/1" });
    expect(parse(`checkpoint=cp%2F2&metadata=${encodeURIComponent(JSON.stringify({ run_id: "r1", step: 0, tags: ["a"] }))}`))
      .toEqual({ limit: 20, checkpoint: "cp/2", metadata: { run_id: "r1", step: 0, tags: ["a"] } });
    expect(parse("metadata=%7B%7D")).toEqual({ limit: 20, metadata: {} });
  });

  it.each([
    ["metadata=not-json", "metadata"], ["metadata=%5B%5D", "metadata"], ["metadata=null", "metadata"],
    ["metadata=1", "metadata"], ["metadata=%22text%22", "metadata"],
    ["metadata=", "metadata"], ["metadata=%7B%7D&metadata=%7B%7D", "metadata"],
    ["checkpoint=", "checkpoint"], ["checkpoint=%20", "checkpoint"], ["checkpoint=a&checkpoint=b", "checkpoint"],
    ["before=cp1&checkpoint=cp2", "checkpoint"],
    ["limit=0", "limit"], ["limit=201", "limit"], ["limit=abc", "limit"], ["limit=1&limit=2", "limit"],
    ["before=", "before"], ["offset=1", "offset"], ["checkpoint_id=cp1", "checkpoint_id"], ["unknown=1", "unknown"]
  ])("refuses %s with invalid_request naming %s in details.field and details.parameter", (query, name) => {
    const error = refusal(query);
    expect([error.code, error.status]).toEqual(["invalid_request", 400]);
    expect(error.details).toEqual({ field: name, parameter: name });
  });

  it("reports an unknown parameter before a bad value of a known one", () => {
    expect(refusal("limit=0&offset=1").details).toEqual({ field: "offset", parameter: "offset" });
  });

  it("refuses metadata over the filter bounds with invalid_request, not a stack error", () => {
    const nested = (levels: number) => `${"[".repeat(levels - 1)}${"]".repeat(levels - 1)}`;
    const deep = `{"a":${nested(4000)}}`;
    const error = refusal(`metadata=${encodeURIComponent(deep)}`);
    expect([error.code, error.status, error.details]).toEqual(["invalid_request", 400, { field: "metadata", parameter: "metadata" }]);
    expect(error.message).toContain("4 levels");
    // The deepest filter allowed: the top object and arrays down to 4 levels in all.
    expect(parse(`metadata=${encodeURIComponent(`{"a":${nested(4)}}`)}`).metadata).toBeDefined();
    expect(refusal(`metadata=${encodeURIComponent(`{"a":${nested(5)}}`)}`).details).toEqual({ field: "metadata", parameter: "metadata" });
  });

  it("keeps a metadata key named __proto__ as an own key", () => {
    const query = parse(`metadata=${encodeURIComponent('{"__proto__":{"x":1}}')}`);
    expect(Object.hasOwn(query.metadata!, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});
