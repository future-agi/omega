import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { typeScriptSyntaxFault } from "./typescript-syntax.js";
import { typeScriptSyntaxFault as unavailable } from "./typescript-syntax-unavailable.js";

describe("graph module syntax check", () => {
  it("accepts valid TypeScript and says the line of a broken module", () => {
    expect(typeScriptSyntaxFault("graph.ts", "export const graph: number = 1;\n")).toBeUndefined();
    expect(typeScriptSyntaxFault("graph.ts", "export const graph: = ;\n")).toEqual({ line: 1 });
    expect(typeScriptSyntaxFault("graph.ts", "const key = 'hunter2';\n\nexport const graph = [key;\n")).toEqual({ line: 3 });
    expect(typeScriptSyntaxFault("graph.cts", "const x: number = 1;\nmodule.exports = { x };\n")).toBeUndefined();
  });

  it("the CLI twin has the same signature and imports nothing", () => {
    expect(unavailable("graph.ts", "export const graph: = ;\n")).toBeUndefined();
    const text = readFileSync(new URL("./typescript-syntax-unavailable.ts", import.meta.url), "utf8");
    expect(text).not.toMatch(/^\s*import\s/m);
    expect(text).not.toMatch(/\brequire\s*\(/);
  });
});
