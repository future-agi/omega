// Bounds on the caller's `values` and `metadata` filters (thread list, count and history, GET and POST). Each is
// matched against up to 1000 candidate threads on the server's event loop, so its size is capped and a bad one is
// refused with a fixed 400 naming the field.
import { describe, expect, it } from "vitest";
import { StudioProtocolError } from "./errors.js";
import { parseStudioThreadHistoryBody, parseStudioThreadHistoryQuery } from "./history-query.js";
import { parseStudioThreadCount, parseStudioThreadQuery } from "./thread.js";

const keys = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, index]));
const nested = (depth: number): Record<string, unknown> => { let value: Record<string, unknown> = { leaf: 1 }; for (let index = 1; index < depth; index += 1) value = { n: value }; return value; };
const long = (chars: number) => ({ text: "x".repeat(chars - '{"text":""}'.length) });

type Parse = (filter: Record<string, unknown>) => unknown;
const parsers: Array<[string, string, Parse]> = [
  ["list values", "values", (filter) => parseStudioThreadQuery(new URLSearchParams({ values: JSON.stringify(filter) }))],
  ["list metadata", "metadata", (filter) => parseStudioThreadQuery(new URLSearchParams({ metadata: JSON.stringify(filter) }))],
  ["count values", "values", (filter) => parseStudioThreadCount({ values: filter })],
  ["count metadata", "metadata", (filter) => parseStudioThreadCount({ metadata: filter })],
  ["history GET metadata", "metadata", (filter) => parseStudioThreadHistoryQuery(new URLSearchParams({ metadata: JSON.stringify(filter) }))],
  ["history POST metadata", "metadata", (filter) => parseStudioThreadHistoryBody({ metadata: filter }, "t1")]
];

describe("T45B-VALUES-FILTER-BOUNDS", () => {
  for (const [label, field, parse] of parsers) {
    it(`${label}: 16 keys, 4 levels and 2048 characters pass`, () => {
      expect(() => parse(keys(16))).not.toThrow();
      expect(() => parse(nested(4))).not.toThrow();
      expect(JSON.stringify(long(2048)).length).toBe(2048);
      expect(() => parse(long(2048))).not.toThrow();
    });
    it(`${label}: 17 keys, 5 levels or 2049 characters give the same fixed 400 naming ${field}`, () => {
      const seen = new Set<string>();
      for (const filter of [keys(17), nested(5), long(2049)]) {
        let error: unknown;
        try { parse(filter); } catch (caught) { error = caught; }
        expect(error, JSON.stringify(filter).slice(0, 60)).toBeInstanceOf(StudioProtocolError);
        const refusal = error as StudioProtocolError;
        expect(refusal.status).toBe(400);
        expect(refusal.code).toBe("invalid_request");
        expect(refusal.details).toMatchObject({ field });
        // A fixed message: it names the bound, never the caller's keys or values.
        expect(refusal.message).not.toContain("k16");
        expect(refusal.message).not.toContain("xxx");
        seen.add(refusal.message);
      }
      expect(seen.size).toBeLessThanOrEqual(3);
    });
  }
});

describe("T45B-DEEP-BODY-METADATA", () => {
  it("a very deeply nested POST history metadata is a 400, not a stack overflow", () => {
    let deep: unknown = 1;
    for (let index = 0; index < 200_000; index += 1) deep = [deep];
    for (const body of [{ metadata: { a: deep } }, { metadata: deep }]) {
      let error: unknown;
      try { parseStudioThreadHistoryBody(body, "t1"); } catch (caught) { error = caught; }
      expect(error).toBeInstanceOf(StudioProtocolError);
      expect((error as StudioProtocolError).status).toBe(400);
    }
  });
  it("the same for a thread count body", () => {
    let deep: unknown = 1;
    for (let index = 0; index < 200_000; index += 1) deep = [deep];
    let error: unknown;
    try { parseStudioThreadCount({ metadata: { a: deep } }); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(StudioProtocolError);
    expect((error as StudioProtocolError).status).toBe(400);
  });
});

describe("T45B-POST-HISTORY-BEFORE-CONFIG", () => {
  const refused = (body: unknown) => { try { parseStudioThreadHistoryBody(body, "t1"); } catch (error) { return error as StudioProtocolError; } return undefined; };
  it("a before config refuses a foreign thread_id and a non-empty checkpoint_ns, as checkpoint does", () => {
    for (const before of [{ checkpoint_id: "c", thread_id: "t2" }, { checkpoint_id: "c", checkpoint_ns: "sub:1" },
      { configurable: { checkpoint_id: "c", thread_id: "t2" } }, { configurable: { checkpoint_id: "c", checkpoint_ns: "sub:1" } }]) {
      const error = refused({ before });
      expect(error, JSON.stringify(before)).toBeInstanceOf(StudioProtocolError);
      expect(error!.status).toBe(400);
      expect(error!.details).toMatchObject({ field: expect.stringMatching(/^before/) });
    }
  });
  it("a before config naming the path's thread, an empty namespace, or neither is accepted", () => {
    expect(parseStudioThreadHistoryBody({ before: { checkpoint_id: "c", thread_id: "t1", checkpoint_ns: "" } }, "t1")).toMatchObject({ before: "c" });
    expect(parseStudioThreadHistoryBody({ before: { configurable: { checkpoint_id: "c", thread_id: "t1", checkpoint_ns: "" } } }, "t1")).toMatchObject({ before: "c" });
    expect(parseStudioThreadHistoryBody({ before: { configurable: { checkpoint_id: "c" } } }, "t1")).toMatchObject({ before: "c" });
  });
});
