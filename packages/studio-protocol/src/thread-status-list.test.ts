import { expect, it } from "vitest";
import { parseStudioThreadCount, parseStudioThreadQuery } from "./thread.js";

// A thread list or count takes one status as before, or a list of them (`status=a,b` or `status=a&status=b`).
it("keeps a single status as status", () => {
  expect(parseStudioThreadQuery(new URLSearchParams({ status: "interrupted" }))).toMatchObject({ status: "interrupted" });
  expect(parseStudioThreadQuery(new URLSearchParams({ status: "interrupted" })).statuses).toBeUndefined();
});

it("reads a comma list and repeated parameters as statuses, without duplicates", () => {
  expect(parseStudioThreadQuery(new URLSearchParams("status=interrupted,paused,waiting")).statuses).toEqual(["interrupted", "paused", "waiting"]);
  expect(parseStudioThreadQuery(new URLSearchParams("status=paused&status=waiting&status=paused")).statuses).toEqual(["paused", "waiting"]);
  expect(parseStudioThreadQuery(new URLSearchParams("status=paused,waiting")).status).toBeUndefined();
});

it("refuses an unknown status or an empty item in a list, naming the parameter", () => {
  for (const bad of ["paused,nope", "paused,", ",paused"]) {
    expect(() => parseStudioThreadQuery(new URLSearchParams({ status: bad }))).toThrow(expect.objectContaining({ code: "invalid_request", details: expect.objectContaining({ parameter: "status" }) }));
  }
});

it("takes a status list in a count body, and still a single string", () => {
  expect(parseStudioThreadCount({ status: ["interrupted", "paused", "waiting"] }).statuses).toEqual(["interrupted", "paused", "waiting"]);
  expect(parseStudioThreadCount({ status: "idle" })).toEqual({ status: "idle" });
  expect(() => parseStudioThreadCount({ status: [] })).toThrow(expect.objectContaining({ details: { field: "status" } }));
  expect(() => parseStudioThreadCount({ status: ["nope"] })).toThrow(expect.objectContaining({ details: { field: "status" } }));
});
