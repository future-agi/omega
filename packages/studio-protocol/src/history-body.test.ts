import { describe, expect, it } from "vitest";
import { StudioProtocolError } from "./errors.js";
import { parseStudioThreadHistoryBody, parseStudioThreadHistoryQuery } from "./history-query.js";

const get = (query: Record<string, string>) => parseStudioThreadHistoryQuery(new URLSearchParams(query));
function refusal(body: unknown): StudioProtocolError {
  try { parseStudioThreadHistoryBody(body, "t1"); } catch (error) { if (error instanceof StudioProtocolError) return error; throw error; }
  throw new Error(`expected ${JSON.stringify(body)} to be refused`);
}

describe("parseStudioThreadHistoryBody", () => {
  it("T45B-POST-HISTORY-EQUALS-GET: every body maps to the query its GET form parses to", () => {
    const meta = { run_id: "r1", tags: ["a"] };
    const table: Array<[unknown, Record<string, string>]> = [
      [{}, {}], [undefined, {}], [null, {}],
      [{ limit: 5 }, { limit: "5" }],
      [{ before: "cp1" }, { before: "cp1" }],
      [{ before: { checkpoint_id: "cp1" } }, { before: "cp1" }],
      [{ before: { configurable: { checkpoint_id: "cp1" } } }, { before: "cp1" }],
      [{ metadata: meta }, { metadata: JSON.stringify(meta) }],
      [{ metadata: {} }, { metadata: "{}" }],
      [{ checkpoint: { checkpoint_id: "cp2" } }, { checkpoint: "cp2" }],
      [{ checkpoint: { checkpoint_ns: "", checkpoint_id: "cp2", thread_id: "t1" } }, { checkpoint: "cp2" }],
      [{ limit: 3, checkpoint: { checkpoint_id: "cp2" }, metadata: meta }, { limit: "3", checkpoint: "cp2", metadata: JSON.stringify(meta) }],
      [{ limit: null, before: null, metadata: null, checkpoint: null }, {}]
    ];
    for (const [body, query] of table) expect(parseStudioThreadHistoryBody(body, "t1"), JSON.stringify(body)).toEqual(get(query));
  });

  it("T45B-POST-HISTORY-UNKNOWN-FIELD-400: an unknown field is refused and named", () => {
    for (const body of [{ offset: 1 }, { limit: 1, extra: true }, { checkpoint_id: "cp1" }]) {
      const error = refusal(body);
      const name = Object.keys(body).find((key) => key !== "limit")!;
      expect([error.code, error.status, error.details]).toEqual(["invalid_request", 400, { field: name, parameter: name }]);
    }
    const inner = refusal({ checkpoint: { checkpoint_id: "cp1", note: "x" } });
    expect([inner.code, inner.status]).toEqual(["invalid_request", 400]);
    expect(inner.details).toMatchObject({ field: "checkpoint.note" });
  });

  it.each([
    [[], "body"], ["text", "body"], [{ limit: "5" }, "limit"], [{ limit: 0 }, "limit"], [{ limit: 201 }, "limit"], [{ limit: 1.5 }, "limit"],
    [{ before: 7 }, "before"], [{ before: "" }, "before"], [{ before: {} }, "before"], [{ before: { configurable: { checkpoint_id: 7 } } }, "before"],
    [{ metadata: [] }, "metadata"], [{ metadata: "x" }, "metadata"],
    [{ checkpoint: "cp" }, "checkpoint"], [{ checkpoint: {} }, "checkpoint"], [{ checkpoint: { checkpoint_id: 3 } }, "checkpoint.checkpoint_id"],
    [{ checkpoint: { checkpoint_id: "cp", checkpoint_ns: 3 } }, "checkpoint.checkpoint_ns"],
    [{ checkpoint: { checkpoint_id: "cp", checkpoint_ns: "sub" } }, "checkpoint.checkpoint_ns"],
    [{ checkpoint: { checkpoint_id: "cp", thread_id: 3 } }, "checkpoint.thread_id"],
    [{ checkpoint: { checkpoint_id: "cp", thread_id: "other" } }, "checkpoint.thread_id"],
    [{ before: "a", checkpoint: { checkpoint_id: "b" } }, "checkpoint"]
  ])("refuses %j and names %s", (body, field) => {
    const error = refusal(body);
    expect([error.code, error.status]).toEqual(["invalid_request", 400]);
    expect(error.details).toMatchObject({ field });
  });
});
