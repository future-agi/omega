import { describe, expect, it } from "vitest";
import { describeLangGraph, pythonBuildOnlyKeys } from "./config.js";

const python = { agent: "./agent.py:graph" };
const node = { agent: "./src/agent.ts:graph" };
const NODE_REASONS: ReadonlyArray<readonly [string, string]> = [
  ["ui", "generative UI components (Omega Studio renders generative UI for LangGraph Python projects; remove the key to load this LangGraph.js project)"],
  ["ui_config", "generative UI settings (Omega Studio renders generative UI for LangGraph Python projects; remove the key to load this LangGraph.js project)"]
];
const PYTHON_DESCRIPTOR = [{ id: "agent", language: "python", module: "./agent.py", export: "graph" }];

describe("langgraph.json ui and ui_config", () => {
  it.each([{ agent: "./src/agent/ui.tsx" }, {}, { a: "x", b: "y" }])("loads a Python project with ui = %j", (ui) => {
    expect(describeLangGraph({ graphs: python, ui }, "langgraph.json")).toEqual(PYTHON_DESCRIPTOR);
  });

  it.each([{ shared: ["react"] }, {}])("loads a Python project with ui_config = %j", (uiConfig) => {
    expect(describeLangGraph({ graphs: python, ui: { agent: "./ui.tsx" }, ui_config: uiConfig }, "langgraph.json")).toEqual(PYTHON_DESCRIPTOR);
  });

  it.each(["x", [], { a: 1 }, { a: ["b"] }, null])("refuses ui = %j on a Python project as a bad component map", (ui) => {
    expect(() => describeLangGraph({ graphs: python, ui }, "langgraph.json")).toThrow(/langgraph\.json ui must map names to component file paths/u);
  });

  it.each(["x", [], 3, null])("refuses ui_config = %j on a Python project", (uiConfig) => {
    expect(() => describeLangGraph({ graphs: python, ui_config: uiConfig }, "langgraph.json")).toThrow(/langgraph\.json ui_config must be an object/u);
  });

  it.each(NODE_REASONS)("refuses %s on a Node project and names the reason", (key, reason) => {
    expect(() => describeLangGraph({ graphs: node, [key]: {} }, "langgraph.json"))
      .toThrow(`langgraph.json sets "${key}": ${reason}, which Omega does not apply.`);
  });

  it("refuses ui and ui_config on a Node project with a valid-looking value", () => {
    expect(() => describeLangGraph({ graphs: node, ui: { agent: "./ui.tsx" }, ui_config: { shared: ["react"] } }, "langgraph.json"))
      .toThrow(/sets "ui":[^]*sets "ui_config":/u);
  });

  it("does not list ui or ui_config as Python build-only keys", () => {
    expect(pythonBuildOnlyKeys({ ui: {}, ui_config: {}, base_image: "x" })).toEqual(["base_image"]);
  });
});
