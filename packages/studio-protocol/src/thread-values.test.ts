// listThreads `values` and `extract` (LangGraph threads.search values= and extract=) and countThreads `values`: parsing.
import { expect, it } from "vitest";
import { parseStudioThreadCount, parseStudioThreadQuery, STUDIO_THREAD_EXTRACT_LIMIT, STUDIO_THREAD_FIELDS } from "./thread.js";

const query = (params: Record<string, string>) => parseStudioThreadQuery(new URLSearchParams(params));
const json = (value: unknown) => JSON.stringify(value);

it("parses values as a JSON object of top-level keys", () => {
  expect(query({ values: json({ topic: "billing", step: { n: 2 } }) }).values).toEqual({ topic: "billing", step: { n: 2 } });
  expect(query({}).values).toBeUndefined();
});

it("parses extract into aliases and dot-path segments, in the given order", () => {
  expect(query({ extract: json({ last: "messages.1.content", topic: "topic" }) }).extract).toEqual([
    { alias: "last", path: ["messages", "1", "content"] }, { alias: "topic", path: ["topic"] }
  ]);
  const ten = Object.fromEntries(Array.from({ length: STUDIO_THREAD_EXTRACT_LIMIT }, (_, index) => [`a${index}`, "x"]));
  expect(query({ extract: json(ten) }).extract).toHaveLength(10);
  expect(query({ extract: json({ ["a".repeat(64)]: "x", "b-_9": "y.z" }) }).extract).toHaveLength(2);
});

it("refuses a malformed values parameter with 400 naming it", () => {
  for (const raw of ["", "{", "[]", "null", "1", "\"text\"", json([{ a: 1 }])]) {
    expect(() => query({ values: raw }), raw).toThrow(expect.objectContaining({
      code: "invalid_request", status: 400, details: { parameter: "values", field: "values" }
    }));
  }
});

it("refuses a malformed extract parameter with 400 naming it", () => {
  const eleven = Object.fromEntries(Array.from({ length: STUDIO_THREAD_EXTRACT_LIMIT + 1 }, (_, index) => [`a${index}`, "x"]));
  for (const raw of [
    "", "{", "[]", "null", json("a"), json({}), json(eleven), json({ a: 1 }), json({ a: null }), json({ a: ["x"] }),
    json({ "": "x" }), json({ ["a".repeat(65)]: "x" }), json({ "a b": "x" }), json({ "a.b": "x" }), json({ "é": "x" }),
    json({ a: "" }), json({ a: "." }), json({ a: "x." }), json({ a: ".x" }), json({ a: "x..y" }), json({ a: "x".repeat(257) }),
    json({ a: Array.from({ length: 33 }, () => "k").join(".") })
  ]) {
    expect(() => query({ extract: raw }), raw).toThrow(expect.objectContaining({
      code: "invalid_request", status: 400, details: { parameter: "extract", field: "extract" }
    }));
  }
});

it("keeps refusing unknown list parameters", () => {
  expect(() => query({ value: json({}) })).toThrow(expect.objectContaining({ details: { parameter: "value" } }));
});

it("select can name extracted", () => {
  expect(STUDIO_THREAD_FIELDS).toContain("extracted");
  expect(query({ select: "extracted", extract: json({ t: "topic" }) }).select).toEqual(["extracted"]);
});

it("countThreads takes values as a JSON object; extract stays list-only", () => {
  expect(parseStudioThreadCount({ values: { topic: "billing" } })).toEqual({ values: { topic: "billing" } });
  for (const values of [[], null, "x", 1, "{\"topic\":\"billing\"}"]) {
    expect(() => parseStudioThreadCount({ values }), json(values)).toThrow(expect.objectContaining({ code: "invalid_request", details: { field: "values" } }));
  }
  expect(() => parseStudioThreadCount({ extract: { t: "topic" } })).toThrow(expect.objectContaining({ code: "invalid_request", details: { field: "extract" } }));
});
