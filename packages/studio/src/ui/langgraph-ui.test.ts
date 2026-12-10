// langgraph.json `ui` / `ui_config`: active for Python graph projects, still refused for Node (LangGraph.js) projects.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { describeLangGraph, pythonBuildOnlyKeys } from "../langgraph/config.js";
import { readLangGraphUi } from "./langgraph-ui.js";

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
function root(config: unknown): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-ui-config-"));
  roots.push(dir);
  writeFileSync(path.join(dir, "langgraph.json"), JSON.stringify(config));
  return dir;
}
const PY = { graphs: { agent: "./agent.py:graph" }, ui: { agent: "./src/ui.tsx" }, ui_config: { shared: ["react"] } };

describe("langgraph.json generative UI settings", () => {
  it("a Python project accepts ui and ui_config", () => {
    expect(describeLangGraph(PY, "langgraph.json").map((graph) => graph.id)).toEqual(["agent"]);
    expect(() => describeLangGraph({ ...PY, ui: { agent: "../out.tsx" } }, "langgraph.json")).not.toThrow();
    expect(() => describeLangGraph({ ...PY, ui: "x" }, "langgraph.json")).toThrow(/ui must map names/u);
  });

  it("ui and ui_config are not build-only keys: they take effect in Studio", () => {
    expect(pythonBuildOnlyKeys({ ui: {}, ui_config: {} })).toEqual([]);
    expect(pythonBuildOnlyKeys({ ui: {}, base_image: "x" })).toEqual(["base_image"]);
  });

  it("reads them as active settings of a Python project", () => {
    expect(readLangGraphUi(root(PY))).toEqual({ ui: { agent: "./src/ui.tsx" }, uiConfig: { shared: ["react"] } });
    expect(readLangGraphUi(root({ graphs: { agent: "./agent.py:graph" }, ui: { agent: "./ui.tsx" } }))).toEqual({ ui: { agent: "./ui.tsx" }, uiConfig: {} });
  });

  it("reads nothing when a Python project sets no ui", () => {
    expect(readLangGraphUi(root({ graphs: { agent: "./agent.py:graph" } }))).toBeUndefined();
  });

  it("a Node project with ui is still refused naming generative UI", () => {
    const node = { graphs: { agent: "./agent.ts:graph" } };
    expect(() => describeLangGraph({ ...node, ui: { agent: "./ui.tsx" } }, "langgraph.json"))
      .toThrow('langgraph.json sets "ui": generative UI components (Omega Studio renders generative UI for LangGraph Python projects; remove the key to load this LangGraph.js project), which Omega does not apply.');
    expect(() => describeLangGraph({ ...node, ui_config: {} }, "langgraph.json"))
      .toThrow('langgraph.json sets "ui_config": generative UI settings (Omega Studio renders generative UI for LangGraph Python projects; remove the key to load this LangGraph.js project), which Omega does not apply.');
    expect(readLangGraphUi(root({ ...node, ui: { agent: "./ui.tsx" } }))).toBeUndefined();
  });
});
