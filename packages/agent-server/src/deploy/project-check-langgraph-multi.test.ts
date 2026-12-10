// A deploy of a langgraph.json with several graphs carries every graph's module and refuses one the bundle cannot carry.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { bundleProject } from "./bundle.js";
import { checkDeployProject } from "./project-check.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function project(graphs: Record<string, string>, files: readonly string[]) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-check-lg-multi-")));
  roots.push(root);
  for (const file of files) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "export const graph = {};\n");
  }
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify({ graphs }));
  return root;
}

describe("deploying a langgraph.json with several graphs", () => {
  it("accepts two modules and bundles both", () => {
    const root = project({ one: "./src/one.mjs:graph", two: "./src/two.ts:graph" }, ["src/one.mjs", "src/two.ts"]);
    expect(checkDeployProject(root)).toMatchObject({ bridge: true, entries: [] });
    expect(bundleProject(root).files.map((file) => file.path)).toEqual(expect.arrayContaining(["langgraph.json", "src/one.mjs", "src/two.ts"]));
  });

  it("refuses when the second graph's module is one the bundle never carries", () => {
    const root = project({ one: "./one.mjs:graph", two: "./node_modules/two.mjs:graph" }, ["one.mjs", "node_modules/two.mjs"]);
    expect(() => checkDeployProject(root)).toThrow(/node_modules\/two\.mjs/);
  });

  it("refuses when a graph is refused by name, saying which", () => {
    const root = project({ one: "./one.mjs:graph", two: "./two.cjs:graph" }, ["one.mjs", "two.cjs"]);
    expect(() => checkDeployProject(root)).toThrow(/Entry "two"/);
  });
});
