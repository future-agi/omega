import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// A test transform that does not hoist imports (the EE Console's vitest setup) evaluates each `import` where it
// stands, so a module-scope use above a mid-file import throws "Cannot access ... before initialization" at load.
// Every import of stores/memory-tombstones.ts sits above its first top-level statement.
const STATEMENT = /^(?:export\s|const\s|let\s|var\s|function\s|async\s+function\s|class\s|type\s|interface\s|enum\s|declare\s)/;

function importOrder(source: string): { lastImport: number; firstStatement: number; lateImports: number[] } {
  const lines = source.split("\n");
  const imports: number[] = [];
  let firstStatement = -1;
  lines.forEach((line, index) => {
    if (/^import[\s{]/.test(line)) imports.push(index + 1);
    else if (firstStatement < 0 && STATEMENT.test(line)) firstStatement = index + 1;
  });
  return {
    lastImport: imports.length ? imports[imports.length - 1]! : 0,
    firstStatement,
    lateImports: imports.filter((line) => firstStatement > 0 && line > firstStatement)
  };
}

describe("memory-tombstones import order", () => {
  it("has no import below its first top-level statement", () => {
    const source = readFileSync(new URL("./stores/memory-tombstones.ts", import.meta.url), "utf8");
    const order = importOrder(source);
    expect(order.firstStatement).toBeGreaterThan(0);
    expect(order.lateImports).toEqual([]);
    expect(order.lastImport).toBeLessThan(order.firstStatement);
  });

  it("finds a late import in a fixture (the check is live)", () => {
    const fixture = ['import { a } from "./a.js";', "const b = a;", 'import { c } from "./c.js";', "export { b, c };"].join("\n");
    expect(importOrder(fixture).lateImports).toEqual([3]);
  });
});
