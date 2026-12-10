import { expect, it } from "vitest";
import { parseStudioThreadQuery } from "./index.js";

const parse = (query: string) => parseStudioThreadQuery(new URLSearchParams(query));

it("sorts by id and status, each ascending by default", () => {
  expect(parse("sort=id")).toMatchObject({ sort: "id", order: "asc" });
  expect(parse("sort=status")).toMatchObject({ sort: "status", order: "asc" });
  expect(parse("sort=status&order=desc")).toMatchObject({ sort: "status", order: "desc" });
  expect(parse("")).toMatchObject({ sort: "updatedAt", order: "desc" });
  expect(parse("sort=name")).toMatchObject({ sort: "name", order: "asc" });
});

it("names every accepted sort when one is refused", () => {
  expect(() => parse("sort=bogus")).toThrow(/updatedAt, createdAt, name, id, status/);
});

it("accepts select of values and interrupts and still refuses config", () => {
  expect(parse("select=values,interrupts").select).toEqual(["values", "interrupts"]);
  expect(() => parse("select=config")).toThrow("select has no thread field config");
});
