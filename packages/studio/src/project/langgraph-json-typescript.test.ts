// A root langgraph.json whose graph is a TypeScript file (./src/agent.ts:graph, as the LangGraph.js docs show) runs without a build step.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverStudioProject } from "./manifest.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function project(config: unknown, files: Readonly<Record<string, string>>) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-langgraph-ts-")));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify(config));
  return root;
}

const PLAIN = "interface State { value: string }\nexport const graph: State = { value: 'x' };\n";

describe("a langgraph.json graph written in TypeScript", () => {
  it.each(["ts", "mts", "cts"])("selects ./src/agent.%s and starts the Node bridge for it", (extension) => {
    const root = project({ graphs: { agent: `./src/agent.${extension}:graph` } }, { [`src/agent.${extension}`]: PLAIN });
    const source = discoverStudioProject(root);
    expect(source.skippedConfigs ?? []).toEqual([]);
    expect(source.langgraphSelection).toEqual({ config: "./langgraph.json", module: `./src/agent.${extension}`, export: "graph", id: "agent" });
    expect(source.bridges).toMatchObject([{ id: "agent", cwd: root }]);
    expect(source.bridges![0]!.argv.slice(2)).toEqual(["--langgraph", "agent", `./src/agent.${extension}`, "graph"]);
  });

  it("opens the stock LangGraph.js starter shape as one runnable entry", () => {
    const root = project({ graphs: { agent: "./src/agent.ts:graph" }, dependencies: ["."] }, { "src/agent.ts": PLAIN });
    const source = discoverStudioProject(root);
    expect(source.skippedConfigs ?? []).toEqual([]);
    expect(source.bridges).toHaveLength(1);
  });

  it("still refuses a .tsx module and a .cjs module, and says which files are accepted", () => {
    for (const file of ["src/agent.tsx", "src/agent.cjs"]) {
      const source = discoverStudioProject(project({ graphs: { agent: `./${file}:graph` } }, { [file]: PLAIN }));
      expect(source.bridges ?? []).toEqual([]);
      expect(source.skippedConfigs).toEqual([{
        file: "langgraph.json",
        reason: `./${file} is not a file type Omega can run for LangGraph execution.`,
        fix: "point langgraph.json at a .js, .mjs, .ts, .mts or .cts file."
      }]);
    }
  });

  it("compiles enums, namespaces and parameter properties, so the module is selected", () => {
    const root = project({ graphs: { agent: "./src/agent.ts:graph" } }, {
      "src/agent.ts": "enum Mode { A, B }\nclass H { constructor(public x: number) {} }\nexport const graph = { mode: Mode.A, h: new H(1) };\n"
    });
    const source = discoverStudioProject(root);
    expect(source.skippedConfigs ?? []).toEqual([]);
    expect(source.bridges).toHaveLength(1);
  });

  it("refuses a module that does not compile with a fixed reason and fix, not a stack trace", () => {
    const root = project({ graphs: { agent: "./src/agent.ts:graph" } }, { "src/agent.ts": "export const graph = ;\n" });
    const source = discoverStudioProject(root);
    expect(source.bridges ?? []).toEqual([]);
    expect(source.skippedConfigs).toEqual([{
      file: "langgraph.json",
      reason: "./src/agent.ts does not compile as TypeScript.",
      fix: "fix the syntax error it reports when you run tsc --noEmit."
    }]);
    expect(JSON.stringify(source.skippedConfigs)).not.toMatch(/at |node:|\/tmp/);
  });

  it("treats a missing graph file as it treats a missing .mjs: skipped, with the generic reason", () => {
    const ts = discoverStudioProject(project({ graphs: { agent: "./src/missing.ts:graph" } }, {}));
    const mjs = discoverStudioProject(project({ graphs: { agent: "./src/missing.mjs:graph" } }, {}));
    expect(ts.bridges ?? []).toEqual([]);
    expect(ts.skippedConfigs).toEqual(mjs.skippedConfigs);
  });
});
