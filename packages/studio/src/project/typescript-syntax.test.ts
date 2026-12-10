import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { typeScriptSyntaxValid } from "./typescript-syntax.js";
import { typeScriptSyntaxValid as unavailable } from "./typescript-syntax-unavailable.js";

describe("graph module syntax check", () => {
  it("accepts valid TypeScript and refuses a broken module", () => {
    expect(typeScriptSyntaxValid("graph.ts", "export const graph: number = 1;\n")).toBe(true);
    expect(typeScriptSyntaxValid("graph.ts", "export const graph: = ;\n")).toBe(false);
    expect(typeScriptSyntaxValid("graph.cts", "const x: number = 1;\nmodule.exports = { x };\n")).toBe(true);
  });

  it("the CLI twin has the same signature and imports nothing", () => {
    expect(unavailable("graph.ts", "export const graph: = ;\n")).toBe(true);
    const text = readFileSync(new URL("./typescript-syntax-unavailable.ts", import.meta.url), "utf8");
    expect(text).not.toMatch(/^\s*import\s/m);
    expect(text).not.toMatch(/\brequire\s*\(/);
  });
});
