import { expect, it } from "vitest";
import { parseStudioThreadCreate, parseStudioThreadQuery } from "./thread.js";

// A thread id is ^[A-Za-z0-9_:][A-Za-z0-9_.:-]{0,127}$, the same for a caller-chosen id and an ids list filter.
const ACCEPTED = ["a", "Z", "0", "_", ":", "a.b", "a-b", "a:b", "A09_.:-", "a".repeat(128), ":".repeat(128)];
const REFUSED = ["", ".a", "-a", ".", "-", "a/b", "a b", " a", "a ", "a\n", "a\r", "é", "aé", "a\u0000", "a".repeat(129), "a,b"];

it.each(ACCEPTED)("accepts thread id %j when creating and listing", (id) => {
  expect(parseStudioThreadCreate({ threadId: id })).toEqual({ threadId: id });
  expect(parseStudioThreadQuery(new URLSearchParams({ ids: id })).ids).toEqual([id]);
});

it.each(REFUSED.filter((id) => !id.includes(",")))("refuses thread id %j when creating and listing", (id) => {
  expect(() => parseStudioThreadCreate({ threadId: id })).toThrow(expect.objectContaining({ details: { field: "threadId" } }));
  expect(() => parseStudioThreadQuery(new URLSearchParams({ ids: `ok,${id}` }))).toThrow(expect.objectContaining({ code: "invalid_request" }));
});

it("refuses an id with a comma when creating, since a list splits on it", () => {
  expect(() => parseStudioThreadCreate({ threadId: "a,b" })).toThrow(expect.objectContaining({ details: { field: "threadId" } }));
});
