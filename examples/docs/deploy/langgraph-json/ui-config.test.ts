// The langgraph.json example of the "Generative UI (ui)" section: `ui` maps a graph name to a component file in the project.
// The file is read as written, checked for that shape, then loaded as a project's langgraph.json by Studio's own reader.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readForeignSources } from "@omega/studio";

const text = readFileSync(new URL("./ui-config.json", import.meta.url), "utf8");

test("ui maps the agent graph to a component file", () => {
  const config: unknown = JSON.parse(text);
  assert.deepEqual(config, {
    graphs: { agent: "./agent.py:graph" },
    ui: { agent: "./ui/components.tsx" }
  });
});

test("Studio reads the file as a Python project whose ui key names a graph it loads", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-langgraph-ui-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "langgraph.json"), text);
  const { graphs } = readForeignSources(join(dir, "langgraph.json"));
  assert.deepEqual(graphs.map((graph) => ({ id: graph.id, language: graph.language, export: graph.export })), [
    { id: "agent", language: "python", export: "graph" }
  ]);
});
