// A root langgraph.json with several JavaScript or TypeScript graphs opens each of them as its own entry.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { discoverStudioProject } from "./manifest.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function project(config: unknown, files: Readonly<Record<string, string>>) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-langgraph-multi-")));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  writeFileSync(path.join(root, "langgraph.json"), JSON.stringify(config));
  return root;
}
const MODULE = "export const graph = {};\nexport const other = {};\n";
const bridgeIds = (source: ReturnType<typeof discoverStudioProject>) => (source.bridges ?? []).map((bridge) => bridge.id);

describe("a langgraph.json with several JavaScript graphs", () => {
  it("opens two graphs from two modules, one bridge per graph, each named by its graph id", () => {
    const root = project({ graphs: { agent: "./src/agent.mjs:graph", second: "./src/second.ts:graph" } }, { "src/agent.mjs": MODULE, "src/second.ts": MODULE });
    const source = discoverStudioProject(root);
    expect(source.skippedConfigs ?? []).toEqual([]);
    expect(bridgeIds(source)).toEqual(["agent", "second"]);
    expect(source.bridges!.map((bridge) => bridge.argv.slice(2))).toEqual([
      ["--langgraph", "agent", "./src/agent.mjs", "graph"], ["--langgraph", "second", "./src/second.ts", "graph"]
    ]);
    expect(source.langgraphSelections).toEqual([
      { config: "./langgraph.json", module: "./src/agent.mjs", export: "graph", id: "agent" },
      { config: "./langgraph.json", module: "./src/second.ts", export: "graph", id: "second" }
    ]);
    expect(source.declarations).toEqual([]);
  });

  it("opens two exports of one module as two entries", () => {
    const root = project({ graphs: { first: "./agent.mjs:graph", second: "./agent.mjs:other" } }, { "agent.mjs": MODULE });
    expect(bridgeIds(discoverStudioProject(root))).toEqual(["first", "second"]);
  });

  it("keeps one graph exactly as before", () => {
    const source = discoverStudioProject(project({ graphs: { agent: "./agent.mjs:graph" } }, { "agent.mjs": MODULE }));
    expect(bridgeIds(source)).toEqual(["agent"]);
    expect(source.langgraphSelection).toEqual({ config: "./langgraph.json", module: "./agent.mjs", export: "graph", id: "agent" });
  });

  it("opens the runnable graphs and gives each refused graph its own reason and fix", () => {
    const root = project({ graphs: { good: "./good.mjs:graph", broken: "./broken.ts:graph", noexport: "./good.mjs", legacy: "./legacy.cjs:graph" } },
      { "good.mjs": MODULE, "broken.ts": "export const graph = ;\n", "legacy.cjs": "module.exports = {};\n" });
    const source = discoverStudioProject(root);
    expect(bridgeIds(source)).toEqual(["good"]);
    expect(source.declarations).toEqual([
      { type: "invalid", id: "broken", module: "./langgraph.json", message: "./broken.ts does not compile as TypeScript. Fix: fix the syntax error it reports when you run tsc --noEmit." },
      { type: "invalid", id: "noexport", module: "./langgraph.json", message: "LangGraph execution requires an explicit public export. Fix: name the export: ./good.mjs:graph." },
      { type: "invalid", id: "legacy", module: "./langgraph.json", message: "./legacy.cjs is not a file type Omega can run for LangGraph execution. Fix: point langgraph.json at a .js, .mjs, .ts, .mts or .cts file." }
    ]);
    expect(JSON.stringify(source.declarations)).not.toMatch(/\/tmp|omega-langgraph-multi/);
  });

  it("records every graph's refusal when none can run", () => {
    const root = project({ graphs: { a: "./a.cjs:graph", b: "./b.cjs:graph" } }, { "a.cjs": "", "b.cjs": "" });
    const source = discoverStudioProject(root);
    expect(source.bridges ?? []).toEqual([]);
    expect(source.skippedConfigs).toEqual([
      { file: "langgraph.json", reason: "Graph a: ./a.cjs is not a file type Omega can run for LangGraph execution.", fix: "point langgraph.json at a .js, .mjs, .ts, .mts or .cts file." },
      { file: "langgraph.json", reason: "Graph b: ./b.cjs is not a file type Omega can run for LangGraph execution.", fix: "point langgraph.json at a .js, .mjs, .ts, .mts or .cts file." }
    ]);
  });

  it("refuses the whole file for an unsupported setting, regardless of the graphs", () => {
    const source = discoverStudioProject(project({ graphs: { a: "./a.mjs:graph", b: "./a.mjs:other" }, dockerfile_lines: ["RUN true"] }, { "a.mjs": MODULE }));
    expect(source.bridges ?? []).toEqual([]);
    expect(source.skippedConfigs).toEqual([expect.objectContaining({ reason: "Unsupported LangGraph execution setting: dockerfile_lines." })]);
  });

  it("no longer says a project needs one graph", () => {
    const source = discoverStudioProject(project({ graphs: { a: "./a.mjs:graph", b: "./a.mjs:other" } }, { "a.mjs": MODULE }));
    expect(JSON.stringify(source)).not.toContain("requires one graph");
  });
});
