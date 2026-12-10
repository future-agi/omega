// Writes the thirteen walk fixtures into <out>/F1 ... F13. Each is a LangGraph.js project whose agent.mjs exports one compiled
// StateGraph. Run: node make-fixtures.mjs <out-dir>; then `npm install` once in <out>/_deps (pinned) and link it, see WALK.md.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const out = process.argv[2];
if (out === undefined) throw new Error("usage: node make-fixtures.mjs <out-dir>");
const G = { agent: "./agent.mjs:graph" };
const agent = `import { StateGraph, Annotation, START, END } from "@langchain/langgraph";
const State = Annotation.Root({ text: Annotation() });
export const graph = new StateGraph(State).addNode("echo", (s) => ({ text: String(s.text ?? "") })).addEdge(START, "echo").addEdge("echo", END).compile();
`;
const fixtures = {
  F1: { graphs: G },
  F2: { graphs: G, env: ".env" },
  F3: { graphs: G, env: { FOO: "bar" } },
  F4: { graphs: G, node_version: "22" },
  F5: { graphs: G, dockerfile_lines: ["RUN echo ok"] },
  F6: { graphs: { a: "./agent.mjs:graph", b: "./other.mjs:graph" }, extra: ["other.mjs"] },
  F7: { graphs: { agent: "./src/agent.ts:graph" }, extra: ["src/agent.ts"] },
  F8: { graphs: G, api_version: "0.2", image_distro: "wolfi" },
  F9: { graphs: { agent: "./agent.mjs" } },
  F10: { graphs: { agent: "./agent.cjs:graph" }, extra: ["agent.cjs"] },
  F11: { graphs: G, dependencies: [] },
  F12: { graphs: G, dependencies: ["."] },
  F13: { graphs: { agent: { path: "./agent.mjs:graph" } } }
};
for (const [name, { extra = [], ...config }] of Object.entries(fixtures)) {
  const dir = path.join(out, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "langgraph.json"), `${JSON.stringify(config, null, 2)}\n`);
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: `walk-${name.toLowerCase()}`, private: true, type: "module" }));
  for (const file of ["agent.mjs", ...extra]) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), agent);
  }
  writeFileSync(path.join(dir, ".env"), "WALK_PLACEHOLDER=1\n");
}
mkdirSync(path.join(out, "_deps"), { recursive: true });
writeFileSync(path.join(out, "_deps", "package.json"), JSON.stringify({
  name: "walk-deps", private: true, type: "module",
  dependencies: { "@langchain/langgraph": "1.7.4", "@langchain/core": "1.4.1", zod: "4.6.7" }
}));
