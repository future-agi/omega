/** The CLI has its own copy of a file of the core package, which does not export it. */
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("the plain names of programs are read as in the core package", () => {
  const text = (file: string): string => readFileSync(new URL(file, import.meta.url), "utf8");
  expect(text("./program-names.ts")).toBe(text("../../../core/src/program-names.ts"));
});
